import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Store } from "../electron/store";
import { Services } from "../electron/services";
import { mediaCommand, speechAudio } from "../electron/video";
import {
  DiarizedTranscriptionSchema,
  mapDiarizedSegments,
  retryDelayMs,
  openAiRetry,
} from "../electron/asr-openai";
import type { Job, Meeting, Settings } from "../shared/types";
import { contextOf } from "../shared/analysis";

const diarized = {
  text: "合并文本",
  language: "chinese",
  duration: 9.5,
  segments: [
    {
      id: "seg_0",
      start: 0.1,
      end: 2.5,
      speaker: "SPEAKER_00",
      text: "第一句。",
    },
    {
      id: "seg_1",
      start: 2.6,
      end: 5.0,
      speaker: "SPEAKER_01",
      text: " 第二句 ",
    },
    { id: "seg_2", start: 5.2, end: 7.0, speaker: "UNKNOWN", text: "待确认。" },
    {
      id: "seg_3",
      start: 8.0,
      end: 7.0,
      speaker: "SPEAKER_00",
      text: "时间倒置丢弃",
    },
    { id: "seg_4", start: 7.1, end: 7.4, speaker: "SPEAKER_00", text: "   " },
  ],
};

test("diarized_json schema and segment mapping", () => {
  const parsed = DiarizedTranscriptionSchema.parse(diarized);
  const segments = mapDiarizedSegments(parsed);
  assert.equal(segments.length, 3);
  assert.equal(segments[0].speaker, "speaker-1");
  assert.equal(segments[1].speaker, "speaker-2");
  assert.equal(segments[1].text, "第二句");
  assert.equal(segments[2].speaker, "unknown");
  assert.equal(segments[2].needsReview, true);
  assert.equal(segments[0].needsReview, undefined);
  for (const s of segments) {
    assert.doesNotThrow(() => assert.ok(s.id));
    assert.notEqual(s.id, "seg_0");
  }
  assert.equal(new Set(segments.map((s) => s.id)).size, 3);
  // 缺失说话人也归为 unknown
  const missing = mapDiarizedSegments(
    DiarizedTranscriptionSchema.parse({
      segments: [{ start: 0, end: 1, text: "x" }],
    }),
  );
  assert.equal(missing[0].speaker, "unknown");
  assert.equal(missing[0].needsReview, true);
});

test("retry policy: 429 bounded backoff, 5xx once, others never", () => {
  assert.deepEqual(
    [0, 1, 2, 3].map((a) => retryDelayMs(429, a)),
    [15000, 30000, 60000, null],
  );
  assert.deepEqual(
    [0, 1].map((a) => retryDelayMs(502, a)),
    [5000, null],
  );
  assert.equal(retryDelayMs(401, 0), null);
  assert.equal(retryDelayMs(413, 0), null);
  assert.equal(retryDelayMs(200, 0), null);
});

async function checkFlac(path: string, seconds: number) {
  const stream = JSON.parse(
    (
      await mediaCommand("ffprobe", [
        "-v",
        "error",
        "-show_entries",
        "stream=codec_name,sample_rate,channels,bits_per_raw_sample",
        "-of",
        "json",
        path,
      ])
    ).toString(),
  ).streams[0];
  assert.equal(stream.codec_name, "flac");
  assert.equal(Number(stream.sample_rate), 16000);
  assert.equal(stream.channels, 1);
  assert.equal(Number(stream.bits_per_raw_sample), 16);
  const decoded = await mediaCommand("ffmpeg", [
    "-v",
    "error",
    "-i",
    path,
    "-f",
    "s16le",
    "-",
  ]);
  assert.equal(decoded.length, seconds * 16000 * 2);
}

/** 生成指定时长、采样率、声道的静音 WAV（真实可解码）。 */
async function silentWav(path: string, layout: string, seconds: number) {
  await mediaCommand("ffmpeg", [
    "-nostdin",
    "-y",
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    `anullsrc=${layout}`,
    "-t",
    String(seconds),
    "-c:a",
    "pcm_s16le",
    path,
  ]);
}

test("speechAudio downsamples capture-rate recordings to 16 kHz mono", async () => {
  const root = mkdtempSync(join(tmpdir(), "speech-audio-"));
  const m = {
    id: randomUUID(),
    audio: "capture.wav",
    mediaType: "audio",
  } as Meeting;
  // A 48 kHz stereo capture-rate recording, as stored for audio-only meetings.
  await silentWav(join(root, m.audio!), "r=48000:cl=stereo", 1.5);
  const source = readFileSync(join(root, m.audio!));
  writeFileSync(join(root, `${m.id}-speech.wav`), source);
  const output = await speechAudio(root, m, "flac");
  assert.equal(output, join(root, `${m.id}-speech.flac`));
  await checkFlac(output, 1.5);
  assert.deepEqual(readFileSync(join(root, m.audio!)), source);
  assert.equal(await speechAudio(root, m, "flac"), output);
});

function waitIdle(services: Services) {
  return async () => {
    const deadline = Date.now() + 15000;
    while (services.controllers.size) {
      if (Date.now() > deadline) throw new Error("task timeout");
      await new Promise((r) => setTimeout(r, 5));
    }
  };
}

function baseSettings(asrUrl: string): Settings {
  return {
    asrUrl,
    asrProtocol: "openai",
    asrModel: "test-asr",
    baseUrl: "http://localhost",
    model: "",
    contextBudget: 32768,
    consent: true,
  };
}

async function meetingWithAudio(
  store: Store,
  root: string,
  keywords: string[],
) {
  const m = store.createMeeting("openai-test", null);
  m.audio = `${m.id}.wav`;
  m.mediaType = "audio";
  m.context = { ...contextOf(), keywords };
  await silentWav(join(root, m.audio), "r=48000:cl=mono", 1);
  store.put("meetings", m);
  return m;
}

test("openai protocol uploads 16 kHz mono audio and maps diarized segments", async () => {
  const root = mkdtempSync(join(tmpdir(), "asr-openai-"));
  const store = new Store(join(root, "db.sqlite"));
  const m = await meetingWithAudio(store, root, ["测试词"]);
  const uploads: Response[] = [];
  let url, auth;
  const server = createServer(async (req, res) => {
    url = req.url;
    auth = req.headers.authorization;
    const chunks: Buffer[] = [];
    for await (const part of req) chunks.push(part);
    uploads.push(
      new Response(Buffer.concat(chunks), {
        headers: { "Content-Type": req.headers["content-type"]! },
      }),
    );
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(diarized));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const settings = baseSettings(
    `http://127.0.0.1:${(server.address() as any).port}`,
  );
  const services = new Services(
    store,
    root,
    () => settings,
    () => "test-key",
  );
  const wait = waitIdle(services);
  try {
    const job = services.start(m.id, "transcribe");
    await wait();
    const done = store.get<Job>("jobs", job.id);
    assert.equal(done.status, "complete", done.error ?? undefined);
    assert.equal(url, "/v1/audio/transcriptions");
    assert.equal(auth, "Bearer test-key");
    assert.equal(uploads.length, 1);
    const form = await uploads[0].formData();
    assert.equal(form.get("model"), "test-asr");
    assert.equal(form.get("prompt"), "测试词");
    assert.equal(form.get("language"), "zh");
    assert.equal(form.get("response_format"), "diarized_json");
    const file = form.get("file");
    assert.ok(file instanceof File);
    assert.equal(file.name, `${m.id}.flac`);
    assert.equal(file.type, "audio/flac");
    const upload = join(root, "upload.flac");
    writeFileSync(upload, new Uint8Array(await file.arrayBuffer()));
    await checkFlac(upload, 1);
    const saved = store.get<Meeting>("meetings", m.id).segments;
    assert.equal(saved.length, 3);
    assert.deepEqual(
      saved.map((s) => s.speaker),
      ["speaker-1", "speaker-2", "unknown"],
    );
    assert.equal(saved[1].text, "第二句");
  } finally {
    server.close();
  }
});

test("openai protocol retries 429 busy with a complete request each time", async () => {
  const root = mkdtempSync(join(tmpdir(), "asr-openai-busy-"));
  const store = new Store(join(root, "db.sqlite"));
  const m = await meetingWithAudio(store, root, []);
  const previous = [...openAiRetry.busy];
  openAiRetry.busy = [80, 80, 80];
  const attempts: Buffer[] = [];
  let sawRetryStep = false;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (p: Buffer) => chunks.push(p));
    req.on("end", () => {
      attempts.push(Buffer.concat(chunks));
      res.setHeader("Content-Type", "application/json");
      if (attempts.length === 1) {
        res.statusCode = 429;
        res.end(
          JSON.stringify({
            error: { code: "busy_retry_later", message: "busy" },
          }),
        );
        return;
      }
      res.end(JSON.stringify(diarized));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const settings = baseSettings(
    `http://127.0.0.1:${(server.address() as any).port}`,
  );
  const services = new Services(
    store,
    root,
    () => settings,
    () => "",
  );
  const wait = waitIdle(services);
  try {
    const job = services.start(m.id, "transcribe");
    const deadline = Date.now() + 15000;
    while (store.all<Job>("jobs").some((j) => j.status === "running")) {
      sawRetryStep ||= store
        .all<Job>("jobs")
        .some((j) => j.step === "转录服务忙，等待重试");
      if (Date.now() > deadline) throw new Error("task timeout");
      await new Promise((r) => setTimeout(r, 2));
    }
    await wait();
    assert.equal(attempts.length, 2);
    const flac = readFileSync(join(root, `${m.id}-speech.flac`));
    for (const body of attempts) assert.ok(body.includes(flac));
    assert.equal(sawRetryStep, true);
    assert.equal(store.get<Job>("jobs", job.id).status, "complete");
  } finally {
    openAiRetry.busy = previous;
    server.close();
  }
});

test("openai protocol surfaces auth failure without retry", async () => {
  const root = mkdtempSync(join(tmpdir(), "asr-openai-auth-"));
  const store = new Store(join(root, "db.sqlite"));
  const m = await meetingWithAudio(store, root, []);
  let requests = 0;
  const server = createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      requests++;
      res.statusCode = 401;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ error: { code: "invalid_api_key" } }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const settings = baseSettings(
    `http://127.0.0.1:${(server.address() as any).port}`,
  );
  const services = new Services(
    store,
    root,
    () => settings,
    () => "",
  );
  const wait = waitIdle(services);
  try {
    const job = services.start(m.id, "transcribe");
    await wait();
    const done = store.get<Job>("jobs", job.id);
    assert.equal(done.status, "failed");
    assert.match(done.error!, /401/);
    assert.match(done.error!, /令牌/);
    assert.equal(requests, 1);
  } finally {
    server.close();
  }
});

test("openai protocol explains an oversized recording without retry", async () => {
  const root = mkdtempSync(join(tmpdir(), "asr-openai-large-"));
  const store = new Store(join(root, "db.sqlite"));
  const m = await meetingWithAudio(store, root, []);
  let requests = 0;
  const server = createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      requests++;
      res.statusCode = 413;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ error: { code: "file_too_large" } }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const settings = baseSettings(
    `http://127.0.0.1:${(server.address() as any).port}`,
  );
  const services = new Services(
    store,
    root,
    () => settings,
    () => "",
  );
  const wait = waitIdle(services);
  try {
    const job = services.start(m.id, "transcribe");
    await wait();
    const done = store.get<Job>("jobs", job.id);
    assert.equal(done.status, "failed");
    assert.match(done.error!, /413/);
    assert.match(done.error!, /上传大小上限/);
    assert.match(done.error!, /file_too_large/);
    assert.equal(requests, 1);
  } finally {
    server.close();
  }
});

test("openai protocol rejects speaker-only repair at start", async () => {
  const root = mkdtempSync(join(tmpdir(), "asr-openai-speakers-"));
  const store = new Store(join(root, "db.sqlite"));
  const m = await meetingWithAudio(store, root, []);
  m.segments = [
    { id: randomUUID(), start: 0, end: 1, speaker: "speaker-1", text: "x" },
  ];
  store.put("meetings", m);
  const settings = baseSettings("http://127.0.0.1:1");
  const services = new Services(
    store,
    root,
    () => settings,
    () => "",
  );
  assert.throws(
    () =>
      services.start(
        m.id,
        "speakers",
        undefined,
        undefined,
        false,
        undefined,
        2,
      ),
    /不支持单独的说话人修复/,
  );
});

test("openai protocol without model name fails early", async () => {
  const root = mkdtempSync(join(tmpdir(), "asr-openai-model-"));
  const store = new Store(join(root, "db.sqlite"));
  const m = await meetingWithAudio(store, root, []);
  const settings = { ...baseSettings("http://127.0.0.1:1"), asrModel: "" };
  const services = new Services(
    store,
    root,
    () => settings,
    () => "",
  );
  assert.throws(() => services.start(m.id, "transcribe"), /转录模型名称/);
  // Failing early must not leave a job or touch the recording.
  assert.equal(store.all("jobs").length, 0);
});
