import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ambientDefaults } from "../shared/ambient";
import { RequestSchema, type Meeting } from "../shared/types";
import { ambientRange, createRangeMeeting } from "../electron/ambient-range";
import { materializeAmbientAudio } from "../electron/ambient-promotion";
import { wavHeader } from "../electron/audio";
import { Store } from "../electron/store";
import { videoAudio } from "../electron/video";

function fixture(t: import("node:test").TestContext) {
  const root = mkdtempSync(join(tmpdir(), "ambient-range-"));
  const store = new Store(join(root, "library.sqlite"));
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const at = (ms: number) => new Date(Date.UTC(2026, 1, 2) + ms).toISOString();
  const range = { start: at(-500), end: at(2500) };
  const session = store.createAmbientSession(ambientDefaults);
  const custom = join(root, "external");
  const second = store.createAmbientSession({
    ...ambientDefaults,
    storageDirectory: custom,
  });
  function clip(
    ms: number,
    sequence: number,
    sample: number,
    sessionId = session.id,
  ) {
    const dir = join(
      sessionId === session.id ? join(root, "ambient") : custom,
      "audio",
      sessionId,
    );
    mkdirSync(dir, { recursive: true });
    const file = `${sessionId}-${sequence}.webm`;
    const bytes = Buffer.concat([
      wavHeader(96000, 48000),
      Buffer.alloc(96000, sample),
    ]);
    if (sample) writeFileSync(join(dir, file), bytes);
    store.putAmbientClip({
      id: randomUUID(),
      sessionId,
      file,
      sequence,
      startedAt: at(ms),
      endedAt: at(ms + 1000),
      bytes: bytes.length,
      retained: false,
      vad: "speech",
    });
  }
  function frame(ms: number, excluded = false) {
    const dir = join(custom, "frames", second.id);
    mkdirSync(dir, { recursive: true });
    const file = `${second.id}-${randomUUID()}.jpg`;
    writeFileSync(join(dir, file), "fixture");
    store.putAmbientFrame({
      id: randomUUID(),
      sessionId: second.id,
      file,
      capturedAt: at(ms),
      displayId: "1",
      displayName: "screen",
      width: 800,
      height: 600,
      excluded,
    });
  }
  const create = async (includeFrames = true) => {
    const { revision } = await ambientRange(store, root, range);
    return createRangeMeeting(store, root, {
      ...range,
      revision,
      title: "Discussion",
      projectId: null,
      includeFrames,
    });
  };
  return { root, store, range, at, clip, frame, create, second };
}

test("range preview and promotion trim across sessions, keep silent gaps and own the media", async (t) => {
  const { store, root, at, range, clip, frame, second, create } = fixture(t);
  clip(-1000, 0, 1);
  clip(0, 1, 0);
  clip(2000, 2, 3, second.id);
  frame(-501);
  frame(10, true);
  frame(2100);
  frame(2500);
  const preview = await ambientRange(store, root, range);
  assert.equal(preview.clips.length, 2);
  assert.equal(preview.frames.length, 1);
  assert.equal(preview.missing, 1);
  assert.deepEqual(preview.gaps, [[at(0), at(2000)]]);
  const m = await create();
  assert.equal(store.ambientSession(second.id).status, "active");
  assert.equal(m.occurredAt, range.start);
  assert.equal(m.mediaType, "audio");
  assert.deepEqual(
    m.ambientSource?.clips.map((c) => c.offsetSeconds),
    [0, 2.5],
  );
  assert.equal(m.video?.frames[0].start, 2.6);
  assert.ok(m.video?.extracted);
  rmSync(join(root, "ambient"), { recursive: true });
  rmSync(join(root, "external"), { recursive: true });
  assert.equal(
    readFileSync(join(root, "frames", m.video!.frames[0].file), "utf8"),
    "fixture",
  );
  const wav = readFileSync(await videoAudio(join(root, "audio"), m));
  assert.equal(wav.length, 44 + 3 * 96000);
  assert.equal(wav.readInt16LE(44), 257);
  assert.ok(wav.subarray(44 + 48000, 44 + 240000).every((x) => x === 0));
  assert.equal(wav.readInt16LE(wav.length - 2), 771);
});

test("preview cannot silently gain new media, and an empty or reversed range creates nothing", async (t) => {
  const { store, root, range, clip, create } = fixture(t);
  assert.equal(
    RequestSchema.safeParse({
      op: "ambient.range.preview",
      ...range,
      start: range.end,
    }).success,
    false,
  );
  await assert.rejects(create(), /音频/);
  clip(0, 0, 1);
  const { revision } = await ambientRange(store, root, range);
  clip(1000, 1, 2);
  await assert.rejects(
    createRangeMeeting(store, root, {
      ...range,
      revision,
      title: "Test",
      projectId: null,
      includeFrames: true,
    }),
    /变化/,
  );
  assert.deepEqual(store.all<Meeting>("meetings"), []);
});

test("concurrent candidate promotions archive one linked meeting and clean up the duplicate", async (t) => {
  const { store, root, range, at, clip, second } = fixture(t);
  clip(0, 0, 1, second.id);
  const candidateId = randomUUID();
  store.putAmbientCandidate({
    id: candidateId,
    sessionId: second.id,
    status: "ended",
    startedAt: at(100),
    endedAt: at(900),
    signals: ["call"],
    meetingId: null,
    confirmedAt: null,
    bufferStart: null,
    bufferEnd: null,
  });
  const { revision } = await ambientRange(store, root, range);
  const create = () =>
    createRangeMeeting(store, root, {
      ...range,
      candidateId,
      revision,
      title: "Call",
      projectId: null,
      includeFrames: false,
    });
  const results = await Promise.allSettled([create(), create()]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  const meetings = store.all<Meeting>("meetings");
  assert.equal(meetings.length, 1);
  const candidate = store.ambientCandidate(candidateId);
  assert.equal(candidate.meetingId, meetings[0].id);
  assert.equal(candidate.status, "promoted");
  assert.equal(candidate.bufferStart, range.start);
  assert.equal(candidate.bufferEnd, range.end);
  assert.equal(meetings[0].ambientSource?.candidateId, candidateId);
  assert.deepEqual(readdirSync(join(root, "audio")), [meetings[0].audio]);
});

test("failed save rolls back archive files and meeting rows", async (t) => {
  const { store, root, clip, frame, create } = fixture(t);
  clip(0, 0, 1);
  frame(0);
  store.db.exec(
    "CREATE TRIGGER fail_save BEFORE UPDATE ON meetings BEGIN SELECT RAISE(ABORT,'fixture error'); END",
  );
  await assert.rejects(create(), /fixture error/);
  assert.deepEqual(store.all("meetings"), []);
  for (const dir of ["audio", "frames"])
    if (existsSync(join(root, dir)))
      assert.deepEqual(readdirSync(join(root, dir)), []);
});

test("downmixing duplicate stereo channels preserves the level of loud speech", async (t) => {
  const { root, at } = fixture(t);
  const path = join(root, "stereo.wav"),
    output = join(root, "mono.wav");
  const header = wavHeader(192000, 48000);
  header.writeUInt16LE(2, 22);
  header.writeUInt32LE(192000, 28);
  header.writeUInt16LE(4, 32);
  writeFileSync(path, Buffer.concat([header, Buffer.alloc(192000, 100)]));
  await materializeAmbientAudio(
    [{ path, startedAt: at(0), endedAt: at(1000) }],
    new Date(at(0)),
    new Date(at(1000)),
    output,
  );
  assert.equal(readFileSync(output).readInt16LE(44), 25700);
});

test("non-round clip offsets preserve the exact first and last sample", async (t) => {
  const { root, range, clip, at, create } = fixture(t);
  range.start = at(0);
  range.end = at(115758);
  clip(0, 0, 1);
  clip(114758, 1, 2);
  const meeting = await create(false);
  const wav = readFileSync(join(root, "audio", meeting.audio!));
  const offset = 44 + 114758 * 96;
  assert.equal(wav.readInt16LE(offset - 2), 0);
  assert.equal(wav.readInt16LE(offset), 514);
  assert.equal(wav.readInt16LE(wav.length - 2), 514);
});

test("long lists are batched and audio-only creation keeps the trailing gap", async (t) => {
  const { store, root, range, clip, at, frame, create } = fixture(t);
  range.start = at(0);
  range.end = at(41000);
  for (let i = 0; i < 40; i++) clip(i * 1000, i, i + 1);
  frame(1000);
  const meeting = await create(false);
  assert.equal(meeting.video, undefined);
  const wav = readFileSync(join(root, "audio", meeting.audio!));
  assert.equal(wav.length, 44 + 41 * 96000);
  for (let i = 0; i < 40; i++) assert.equal(wav[44 + i * 96000], i + 1);
  assert.equal(wav.at(-1), 0);
  assert.equal(store.all("meetings").length, 1);
});
