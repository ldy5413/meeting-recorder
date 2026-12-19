import { languageFixture, languageHttpFixture } from "./language-fixture";
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  readdirSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { Store, checkEvidence, validateClaims } from "../electron/store";
import { Services } from "../electron/services";
import { visualGroups } from "../shared/visual";
import {
  EvidenceSchema,
  type Claim,
  type Job,
  type Meeting,
  type VisualFrame,
  type Settings,
} from "../shared/types";
import { backup, stageRestore } from "../electron/backup";
import { markdown } from "../electron/export";
import {
  mediaCommand,
  importMedia,
  extractFrames,
  readScreenshot,
  selectFrameTimes,
  samePixels,
  inspectPixels,
  frameDirectory,
  probeVideo,
  videoAudio,
} from "../electron/video";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "meeting-video-")),
    library = join(root, "library"),
    audio = join(library, "audio");
  mkdirSync(audio, { recursive: true });
  mkdirSync(join(library, "frames"));
  const store = new Store(join(library, "library.sqlite"));
  const meeting = store.createMeeting(
    "Video",
    store.createProject("Review").id,
  );
  const frame: VisualFrame = {
    id: randomUUID(),
    file: `${randomUUID()}.jpg`,
    start: 0,
    end: 20,
    title: "计划",
    text: "计划日期 9月20日，方案 B",
    uncertain: "",
    excluded: false,
    model: "vision",
    contentType: "content",
    parameters: [],
  };
  const segment = {
    id: randomUUID(),
    start: 5,
    end: 10,
    text: "这还是草案，日期尚未确定。",
    speaker: "speaker_0",
  };
  meeting.audio = `${meeting.id}.mp4`;
  meeting.video = {
    duration: 20,
    width: 1920,
    height: 1080,
    hasAudio: true,
    extracted: true,
    revision: 1,
    frames: [frame],
  };
  writeFileSync(join(audio, meeting.audio), "video");
  writeFileSync(join(library, "frames", frame.file), "image");
  store.put("meetings", meeting);
  store.saveTranscript(meeting.id, 0, [segment], {});
  return {
    root,
    library,
    audio,
    store,
    meeting: store.get<Meeting>("meetings", meeting.id),
    frame,
    segment,
  };
}
function claim(frame: VisualFrame): Claim {
  return {
    kind: "summary",
    text: "展示的日期为 9月20日，尚未确认",
    owner: null,
    due: null,
    targetId: null,
    change: "new",
    evidence: [{ frameId: frame.id, quote: "计划日期 9月20日" }],
  };
}

test("visual evidence cannot masquerade as speech or establish a decision, deadline or owner", () => {
  const { store, frame, segment } = fixture();
  try {
    const c = claim(frame);
    validateClaims([c], [segment], [], {}, [frame]);
    assert.throws(() => checkEvidence(c.evidence, [segment]));
    assert.throws(() =>
      checkEvidence(
        [{ segmentId: frame.id, quote: frame.text }],
        [segment],
        [frame],
      ),
    );
    assert.throws(() =>
      EvidenceSchema.parse({
        segmentId: segment.id,
        frameId: frame.id,
        quote: "x",
      }),
    );
    for (const changes of [
      { kind: "decision" },
      { kind: "todo" },
      { owner: "某人" },
      { due: "9月20日" },
      { change: "complete" },
    ])
      assert.throws(() =>
        validateClaims([{ ...c, ...changes } as Claim], [segment], [], {}, [
          frame,
        ]),
      );
    assert.throws(() =>
      checkEvidence(
        [{ frameId: frame.id, quote: "虚构数值" }],
        [segment],
        [frame],
      ),
    );
  } finally {
    store.close();
  }
});

test("time alignment uses each screenshot instant, retaining speech between distant captures as audio only", () => {
  const times = [20, 110, 130];
  const frames = times.map((start, i) => ({
    id: randomUUID(),
    file: `${randomUUID()}.jpg`,
    start,
    end: times[i + 1] ?? 220,
    title: "",
    text: "slide",
    uncertain: "",
    excluded: false,
  }));
  const segments = [0, 35, 60, 110, 120, 170].map((start) => ({
    id: randomUUID(),
    start,
    end: start + 5,
    text: "speech",
    speaker: "s",
  }));
  const groups = visualGroups(segments, frames, 4000);
  assert.deepEqual(
    groups.map((g) => ({
      frames: g.frames.map((f) => f.start),
      speech: g.segments.map((s) => s.start),
    })),
    [
      { frames: [20, 110], speech: [0, 35, 110, 120] },
      { frames: [], speech: [60, 170] },
      { frames: [130], speech: [110, 120] },
    ],
  );
  assert.throws(() => visualGroups(segments, frames, 10));
});

test("uncovered speech stays in audio-only groups instead of inheriting an old slide", () => {
  const { store, frame, segment } = fixture();
  try {
    const later = { ...segment, id: randomUUID(), start: 180, end: 190 };
    const groups = visualGroups([segment, later], [frame], 4000, 1);
    assert.ok(
      groups.find((g) => g.segments.some((s) => s.id === later.id))?.frames
        .length === 0,
    );
    assert.ok(
      groups.some(
        (g) =>
          g.frames.length === 1 && g.segments.some((s) => s.id === segment.id),
      ),
    );
  } finally {
    store.close();
  }
});

test("participant-only frames are classified and excluded without changing the transcript or original observation", async () => {
  const { store, meeting, audio, frame } = fixture();
  delete meeting.video!.frames[0].contentType;
  store.put("meetings", meeting);
  const services = new Services(
    store,
    audio,
    () => ({
      asrUrl: "http://localhost",
      baseUrl: "http://localhost",
      model: "vision",
      consent: true,
      visualConsent: true,
      contextBudget: 32768,
    }),
    () => "",
  );
  services.chat = async (_system, data) => {
    const language = languageFixture(data);
    if (language) return language;
    const value =
      data && typeof data === "object" && "frameId" in data
        ? { contentType: "participants" }
        : { claims: [] };
    return { value, raw: JSON.stringify(value) };
  };
  try {
    const job = services.start(meeting.id, "visuals");
    while (services.controllers.size)
      await new Promise((r) => setTimeout(r, 5));
    assert.equal(store.get<Job>("jobs", job.id).status, "complete");
    const m = store.get<Meeting>("meetings", meeting.id);
    assert.equal(m.video!.frames[0].excluded, true);
    assert.equal(m.video!.frames[0].text, frame.text);
    assert.deepEqual(m.segments, meeting.segments);
    const analysis = services.start(meeting.id, "analyze", true);
    while (services.controllers.size)
      await new Promise((r) => setTimeout(r, 5));
    assert.equal(store.get<Job>("jobs", analysis.id).status, "complete");
    const latest = store.get<Meeting>("meetings", meeting.id);
    assert.deepEqual(latest.analyses[0].visual?.frames, []);
    assert.equal(latest.analyses[0].visual?.topicFiltered, true);
    assert.deepEqual(latest.segments, meeting.segments);
    // Without a transcript or usable images there is no source for a report.
    latest.video!.hasAudio = false;
    latest.segments = [];
    latest.context!.reportLanguage = "zh-CN";
    store.put("meetings", latest);
    const silent = services.start(meeting.id, "analyze", true);
    while (services.controllers.size)
      await new Promise((r) => setTimeout(r, 5));
    assert.match(
      store.get<Job>("jobs", silent.id).error!,
      /没有可分析的画面或转录/,
    );
    assert.equal(store.get<Meeting>("meetings", meeting.id).analyses.length, 1);
  } finally {
    store.close();
  }
});

test("original-image review rejects false visual facts, retries failed work and preserves historical frame citations", async () => {
  const f = fixture();
  let failReview = true,
    reviewedWithImage = false,
    generated = 0;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    const request = JSON.parse(body),
      content = request.messages[1].content;
    const input = JSON.parse(
      typeof content === "string" ? content : content[0].text,
    );
    if (languageHttpFixture(input, res)) return;
    let value: unknown;
    if (input.proposedClaims) {
      reviewedWithImage =
        Array.isArray(content) &&
        content[1].type === "image_url" &&
        request.model === "vision";
      if (failReview && input.frames) {
        res.writeHead(503).end();
        return;
      }
      value = {
        reviews: input.proposedClaims.map((_: any, index: number) => ({
          index,
          supported: index === 0,
          novel: true,
          meetingRelated: true,
          topicSegmentId: f.segment.id,
          reason: "对照发言与原图",
        })),
      };
    } else if (input.sections) value = { supported: true };
    else if (input.claims)
      value = {
        sections: [{ title: "展示内容", claimIndices: [0], children: [] }],
      };
    else if (!input.frames) value = { claims: [] };
    else {
      generated++;
      value = {
        claims: [
          {
            ...claim(f.frame),
            evidence: [
              ...claim(f.frame).evidence,
              { segmentId: f.segment.id, quote: f.segment.text },
            ],
          },
          {
            ...claim(f.frame),
            text: "日期已确定",
            evidence: [
              ...claim(f.frame).evidence,
              { segmentId: f.segment.id, quote: f.segment.text },
            ],
          },
        ],
      };
    }
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        choices: [
          {
            finish_reason: "stop",
            message: { content: JSON.stringify(value) },
          },
        ],
      }),
    );
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const settings: Settings = {
    asrUrl: "http://127.0.0.1",
    baseUrl: `http://127.0.0.1:${(server.address() as any).port}`,
    model: "text",
    visionModel: "vision",
    contextBudget: 65536,
    consent: true,
    visualConsent: false,
  };
  const services = new Services(
    f.store,
    f.audio,
    () => settings,
    () => "",
  );
  const wait = async () => {
    // Parallel CI tests share disk I/O; this verifies completion, not latency.
    const end = Date.now() + 30000;
    while (services.controllers.size) {
      if (Date.now() > end) throw new Error("timeout");
      await new Promise((r) => setTimeout(r, 5));
    }
  };
  try {
    assert.throws(() => services.start(f.meeting.id, "analyze", true), /画面/);
    settings.visualConsent = true;
    const job = services.start(f.meeting.id, "analyze", true);
    await wait();
    assert.equal(f.store.get<Job>("jobs", job.id).status, "failed");
    assert.equal(
      f.store.get<Meeting>("meetings", f.meeting.id).analyses.length,
      0,
    );
    failReview = false;
    services.retry(job.id);
    await wait();
    assert.equal(f.store.get<Job>("jobs", job.id).status, "complete");
    assert.ok(reviewedWithImage);
    assert.equal(generated, 2);
    const m = f.store.get<Meeting>("meetings", f.meeting.id),
      a = m.analyses[0];
    assert.equal(a.claims.length, 1);
    assert.equal(a.mode, "visual");
    assert.equal(a.visual?.frames.length, 1);
    assert.equal(f.store.all("records").length, 0);
    m.video!.frames[0].excluded = true;
    m.video!.revision++;
    f.store.put("meetings", m);
    assert.equal(
      f.store.resolveEvidence(a.claims[0].evidence[0]).frame?.file,
      f.frame.file,
    );
    const output = markdown(m, a.id);
    assert.match(output, /画面依据/);
    assert.match(output, new RegExp(`#f-${f.frame.id}`));
    assert.match(output, /分析已过期/);
    const archive = join(f.root, "backup.tar.gz");
    await backup(f.store, f.library, archive);
    const restored = new Store(
      join(await stageRestore(archive, f.library), "library.sqlite"),
    );
    assert.equal(
      restored.resolveEvidence(a.claims[0].evidence[0]).frame?.file,
      f.frame.file,
    );
    restored.close();
    const failed = {
      ...job,
      id: randomUUID(),
      status: "failed" as const,
      visualSnapshot: a.visual,
    };
    f.store.put("jobs", failed);
    services.retry(failed.id);
    await wait();
    assert.match(f.store.get<Job>("jobs", failed.id).error!, /画面已改变/);
  } finally {
    for (const id of services.controllers.keys()) await services.cancel(id);
    await wait();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    f.store.close();
  }
});

test("stable slide sampling skips transitions, protects local edits and keeps a scrolling timeline", () => {
  const slide = (n: number) => Buffer.alloc(160 * 90, n);
  const edited = slide(200);
  edited.fill(80, 500, 508);
  const sample = (images: Buffer[]) => {
    const scan = selectFrameTimes();
    images.forEach((image, i) => scan.add(image, i * 2));
    return scan.finish();
  };
  assert.deepEqual(
    sample([
      slide(20),
      slide(20),
      slide(100),
      slide(200),
      slide(200),
      edited,
      edited,
    ]),
    [0, 6, 10],
  );
  assert.deepEqual(
    sample([slide(20), slide(20), slide(200), slide(20), slide(20)]),
    [0, 4, 8],
  );
  // A page appears briefly, changes slightly, then returns to a moving cursor.
  const page = slide(20);
  page.fill(200, 0, 610);
  const updated = Buffer.from(page);
  updated.fill(200, 610, 700);
  const returned = slide(20);
  returned.fill(200, 800, 860);
  assert.deepEqual(
    sample([slide(20), slide(20), page, updated, returned, slide(20)]),
    [0, 6, 10],
  );
  assert.deepEqual(sample(Array(50).fill(slide(200))), [0, 90]);
  const cursor = slide(200);
  cursor.fill(45, 500, 505);
  assert.deepEqual(
    sample([slide(200), slide(200), cursor, cursor, cursor]),
    [0],
  );
  const scrolling = sample(
    Array.from({ length: 30 }, (_, i) => slide((i * 37) % 255)),
  );
  assert.ok(scrolling.length >= 6 && scrolling.at(-1)! >= 50);
  const yuv = Buffer.alloc(160 * 90 * 3, 128);
  const light = Buffer.from(yuv);
  light.fill(220, 160 * 90, 160 * 90 + 10);
  assert.deepEqual(sample([yuv, yuv, light, light]), [0, 4]);
  const noise = Buffer.from(yuv);
  noise.fill(140, 160 * 90);
  assert.deepEqual(sample([yuv, yuv, noise, noise]), [0]);
  const a = slide(200),
    b = slide(201);
  assert.ok(samePixels(a, b));
  b[500] = 85;
  assert.equal(samePixels(a, b), false);
});

test("local blank detection checks every pixel and dense layouts retain small marks", () => {
  const image = Buffer.alloc(320 * 180 * 4, 255);
  const inspect = () =>
    inspectPixels({ pixels: image, width: 320, height: 180 });
  assert.ok(inspect().blank);
  image[image.length - 2] = 220;
  assert.ok(!inspect().blank);
  for (let i = 0; i < image.length; i += 4) image.fill(0, i, i + 3);
  assert.ok(inspect().blank);
  image[4] = 40;
  assert.ok(!inspect().blank);
  assert.ok(!inspect().dense);
  for (let i = 0; i < image.length; i += 8) image.fill(255, i, i + 3);
  assert.ok(inspect().dense);
  image.fill(100);
  assert.ok(!inspect().blank);
});

test("local media processing imports an actual video, extracts scene frames and audio without changing source", async (t) => {
  try {
    await mediaCommand("ffmpeg", ["-version"]);
  } catch {
    t.skip("FFmpeg not installed");
    return;
  }
  const f = fixture();
  try {
    const source = join(f.root, "synthetic.mp4");
    await mediaCommand("ffmpeg", [
      "-nostdin",
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=c=white:s=320x180:r=2:d=4",
      "-f",
      "lavfi",
      "-i",
      "color=c=blue:s=320x180:r=2:d=4",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=8",
      "-filter_complex",
      "[0:v][1:v]concat=n=2:v=1:a=0[v]",
      "-map",
      "[v]",
      "-map",
      "2:a",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-shortest",
      source,
    ]);
    const original = readFileSync(source),
      m = f.store.createMeeting("Synthetic", null);
    const imported = await importMedia(f.store, f.audio, m.id, source);
    assert.ok(imported.video?.hasAudio);
    assert.equal(imported.video?.width, 320);
    const frames = await extractFrames(
      join(f.audio, imported.audio!),
      frameDirectory(f.audio),
      imported.video!.duration,
      () => {},
    );
    assert.ok(frames.length >= 2);
    assert.equal(frames[0].start, 0);
    assert.ok(frames.some((frame) => frame.start >= 4));
    assert.ok(
      readFileSync(join(frameDirectory(f.audio), frames[0].file)).length > 100,
    );
    const audio = await videoAudio(f.audio, imported);
    assert.equal(readFileSync(audio).subarray(0, 4).toString(), "RIFF");
    assert.deepEqual(readFileSync(source), original);
    await assert.rejects(
      importMedia(f.store, f.audio, m.id, source),
      /新建会议/,
    );
    const ctrl = new AbortController();
    ctrl.abort();
    await assert.rejects(mediaCommand("ffmpeg", ["-version"], ctrl.signal));
  } finally {
    f.store.close();
  }
});

test("prefetch one FFmpeg batch during inference and resume the persisted prefix after failure", async (t) => {
  try {
    await mediaCommand("ffmpeg", ["-version"]);
  } catch {
    return t.skip("FFmpeg not installed");
  }
  const f = fixture();
  t.after(() => f.store.close());
  const source = join(f.root, "pages.mp4");
  // Green and red have almost the same luminance; both states must survive.
  const colors = [
    "black",
    "white",
    "blue",
    "yellow",
    "green",
    "red",
    "cyan",
    "purple",
    "lime",
    "navy",
  ];
  await mediaCommand("ffmpeg", [
    "-nostdin",
    "-v",
    "error",
    ...colors.flatMap((c) => [
      "-f",
      "lavfi",
      "-i",
      `color=c=${c}:s=160x90:r=2:d=6`,
    ]),
    "-filter_complex",
    `concat=n=${colors.length}:v=1:a=0`,
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    source,
  ]);
  const m = await importMedia(
    f.store,
    f.audio,
    f.store.createMeeting("Pages", null).id,
    source,
  );
  const directory = frameDirectory(f.audio);
  const originals = readdirSync(directory);
  const count = () => readdirSync(directory).length - originals.length;
  const config: Settings = {
    baseUrl: "http://localhost",
    asrUrl: "http://localhost",
    model: "fixture",
    contextBudget: 232768,
    consent: true,
    visualConsent: true,
  };
  const svc = new Services(
    f.store,
    f.audio,
    () => config,
    () => "",
  );
  const current = () => f.store.get<Meeting>("meetings", m.id).video!;
  const job = {} as Job;
  let calls = 0;
  svc.chat = async (_system, input: any) => {
    const frames = (input.imageOrder ?? ["F1"]).map((frameId: string) => ({
      frameId,
      contentType: "content",
      title: frameId,
      text: frameId,
      parameters: [],
    }));
    if (++calls === 1) {
      assert.equal(current().extracted, false);
      assert.equal(current().frames.length, 4);
      const until = Date.now() + 5000;
      while (count() < 8 && Date.now() < until)
        await new Promise((r) => setTimeout(r, 5));
      assert.equal(count(), 8);
      frames.pop();
    } else if (calls === 2) throw new Error("unavailable");
    const value = input.imageOrder ? { frames } : frames[0];
    return { value, raw: JSON.stringify(value) };
  };
  await assert.rejects(
    svc.prepareVisuals(m, job, new AbortController().signal, () => {}),
    /unavailable/,
  );
  const prefix = current().frames;
  assert.equal(prefix.filter((p) => p.model).length, 3);
  assert.equal(count(), 4);
  assert.ok(!current().extracted);
  const mismatch = f.store.get<Meeting>("meetings", m.id);
  mismatch.video!.frames[0].start++;
  await assert.rejects(
    svc.prepareVisuals(mismatch, job, new AbortController().signal, () => {}),
    /录像选帧时间已变化/,
  );
  assert.equal(count(), 4);
  assert.deepEqual(current().frames, prefix);
  await svc.prepareVisuals(
    f.store.get<Meeting>("meetings", m.id),
    job,
    new AbortController().signal,
    () => {},
  );
  assert.ok(current().extracted);
  assert.deepEqual(
    current()
      .frames.slice(0, 4)
      .map((p) => p.id),
    prefix.map((p) => p.id),
  );
  assert.equal(current().frames.length, colors.length);
  assert.ok(current().frames.every((p) => p.model));
  assert.equal(count(), colors.length);

  const cancelled = await importMedia(
    f.store,
    f.audio,
    f.store.createMeeting("Cancel", null).id,
    source,
  );
  const controller = new AbortController();
  svc.chat = async () => {
    controller.abort();
    controller.signal.throwIfAborted();
    throw new Error("unexpected response");
  };
  await assert.rejects(
    svc.prepareVisuals(cancelled, {} as Job, controller.signal, () => {}),
    { name: "AbortError" },
  );
  const partial = f.store.get<Meeting>("meetings", cancelled.id).video!;
  assert.ok(!partial.extracted);
  assert.equal(partial.frames.length, 4);
  assert.ok(partial.frames.every((frame) => !frame.model));
  assert.equal(count(), colors.length + 4);
});

test("frame extraction preserves the timeline when a recording changes resolution before an audio-only tail", async (t) => {
  try {
    await mediaCommand("ffmpeg", ["-version"]);
  } catch {
    t.skip("FFmpeg not installed");
    return;
  }
  const root = mkdtempSync(join(tmpdir(), "meeting-video-resize-"));
  // Like a resized screen capture: VP8 changes dimensions in one stream, and
  // audio outlasts the last video frame. A restarted fps filter pads from zero.
  for (const [name, size, color, duration] of [
    ["first", "320x180", "white", 13.1],
    ["second", "400x180", "black", 4],
    ["third", "180x320", "white", 2.7],
  ] as const) {
    await mediaCommand("ffmpeg", [
      "-nostdin",
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      `color=c=${color}:s=${size}:r=10:d=${duration}`,
      "-c:v",
      "libvpx",
      "-deadline",
      "realtime",
      join(root, `${name}.webm`),
    ]);
  }
  const source = join(root, "resized.webm"),
    list = join(root, "parts.txt");
  writeFileSync(
    list,
    "file 'first.webm'\nfile 'second.webm'\nfile 'third.webm'\n",
  );
  await mediaCommand("ffmpeg", [
    "-nostdin",
    "-v",
    "error",
    "-f",
    "concat",
    "-safe",
    "0",
    "-i",
    list,
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:duration=20.1",
    "-c:v",
    "copy",
    "-c:a",
    "libopus",
    source,
  ]);
  const original = readFileSync(source),
    video = await probeVideo(source);
  assert.ok(video && video.duration > 20);
  const directory = join(root, "frames");
  const frames = await extractFrames(
    source,
    directory,
    video.duration,
    () => {},
  );
  assert.deepEqual(
    frames.map((frame) => frame.start),
    [0, 14, 18],
  );
  assert.equal(frames.at(-1)!.end, video.duration);
  for (const [index, dimensions] of [
    [320, 180],
    [400, 180],
    [180, 320],
  ].entries()) {
    const file = join(directory, frames[index].file);
    const raw = await mediaCommand("ffprobe", [
      "-v",
      "error",
      "-show_entries",
      "stream=width,height",
      "-of",
      "json",
      file,
    ]);
    const image = JSON.parse(raw.toString()).streams[0];
    assert.deepEqual([image.width, image.height], dimensions);
    const screenshot = await readScreenshot(directory, frames[index]);
    assert.deepEqual([screenshot.width, screenshot.height], dimensions);
    const pixels = await mediaCommand("ffmpeg", [
      "-nostdin",
      "-v",
      "error",
      "-i",
      file,
      "-vf",
      "scale=1:1,format=gray",
      "-frames:v",
      "1",
      "-f",
      "rawvideo",
      "pipe:1",
    ]);
    assert.ok(index === 1 ? pixels[0] < 10 : pixels[0] > 245);
  }
  assert.deepEqual(readFileSync(source), original);
});
