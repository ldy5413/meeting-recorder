import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Store } from "../electron/store";
import { Services } from "../electron/services";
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
  assert.equal(retryDelayMs(200, 0), null);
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

function meetingWithAudio(store: Store, root: string, keywords: string[]) {
  const m = store.createMeeting("openai-test", null);
  m.audio = `${m.id}.wav`;
  m.context = { ...contextOf(), keywords };
  writeFileSync(join(root, m.audio), "test audio");
  store.put("meetings", m);
  return m;
}

test("openai protocol transcribe maps diarized segments end to end", async () => {
  const root = mkdtempSync(join(tmpdir(), "asr-openai-"));
  const store = new Store(join(root, "db.sqlite"));
  const m = meetingWithAudio(store, root, ["测试词"]);
  let requests = 0;
  let sawPrompt = false;
  let sawModel = false;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (p: Buffer) => chunks.push(p));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      requests++;
      assert.equal(req.url, "/v1/audio/transcriptions");
      assert.match(req.headers.authorization!, /Bearer/);
      sawModel ||= /name="model"\r\n\r\ntest-asr/.test(body);
      sawPrompt ||= /name="prompt"\r\n\r\n测试词/.test(body);
      assert.match(body, /name="language"\r\n\r\nzh/);
      assert.match(body, /name="response_format"\r\n\r\ndiarized_json/);
      assert.match(body, /test audio/);
      res.setHeader("Content-Type", "application/json");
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
    () => "test-key",
  );
  const wait = waitIdle(services);
  try {
    const job = services.start(m.id, "transcribe");
    await wait();
    const done = store.get<Job>("jobs", job.id);
    assert.equal(done.status, "complete");
    assert.equal(sawModel, true);
    assert.equal(sawPrompt, true);
    const saved = store.get<Meeting>("meetings", m.id).segments;
    assert.equal(saved.length, 3);
    assert.deepEqual(
      saved.map((s) => s.speaker),
      ["speaker-1", "speaker-2", "unknown"],
    );
    assert.equal(saved[1].text, "第二句");
    assert.equal(requests, 1);
  } finally {
    server.close();
  }
});

test("openai protocol retries 429 busy then completes", async () => {
  const root = mkdtempSync(join(tmpdir(), "asr-openai-busy-"));
  const store = new Store(join(root, "db.sqlite"));
  const m = meetingWithAudio(store, root, []);
  const previous = [...openAiRetry.busy];
  openAiRetry.busy = [80, 80, 80];
  let responses = 0;
  let sawRetryStep = false;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (p: Buffer) => (body += p.toString("binary")));
    req.on("end", () => {
      responses++;
      res.setHeader("Content-Type", "application/json");
      if (responses === 1) {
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
    assert.equal(responses, 2);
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
  const m = meetingWithAudio(store, root, []);
  let requests = 0;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (p: Buffer) => (body += p.toString("binary")));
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

test("openai protocol rejects speaker-only repair at start", () => {
  const root = mkdtempSync(join(tmpdir(), "asr-openai-speakers-"));
  const store = new Store(join(root, "db.sqlite"));
  const m = meetingWithAudio(store, root, []);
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

test("openai protocol without model name fails early", () => {
  const root = mkdtempSync(join(tmpdir(), "asr-openai-model-"));
  const store = new Store(join(root, "db.sqlite"));
  const m = meetingWithAudio(store, root, []);
  const settings = { ...baseSettings("http://127.0.0.1:1"), asrModel: "" };
  const services = new Services(
    store,
    root,
    () => settings,
    () => "",
  );
  assert.throws(() => services.start(m.id, "transcribe"), /转录模型名称/);
});
