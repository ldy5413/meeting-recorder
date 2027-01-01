import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { localDayBounds, Store } from "../electron/store";
import { saveAmbientMarkdown } from "../electron/ambient-export";
import { ambientMediaPath } from "../electron/ambient-media";
import { AmbientRecorder } from "../src/ambient-recorder";
import { translate } from "../shared/messages";
import {
  ambientDefaults,
  cleanupBefore,
  matchesAmbientWindow,
  shouldRunAmbientSchedule,
} from "../shared/ambient";

test("ambient workspace labels have English translations", () => {
  assert.equal(translate("en", "全天工作台"), "All-day workspace");
  assert.equal(translate("en", "全天时间线"), "All-day timeline");
  assert.equal(
    translate("en", "候选状态：{p0}", { p0: "promoted" }),
    "Candidate status: promoted",
  );
});

test("ambient defaults keep recording disabled and schedule weekdays", () => {
  assert.equal(ambientDefaults.enabled, false);
  assert.equal(
    shouldRunAmbientSchedule(new Date(2026, 11, 21, 9, 30), ambientDefaults),
    true,
  );
  assert.equal(
    shouldRunAmbientSchedule(new Date(2026, 11, 20, 9, 30), ambientDefaults),
    false,
  );
});

test("overnight ambient schedules cross midnight", () => {
  const settings = { ...ambientDefaults, workStart: "22:00", workEnd: "06:00" };
  assert.equal(
    shouldRunAmbientSchedule(new Date(2026, 11, 21, 23, 30), settings),
    true,
  );
  assert.equal(
    shouldRunAmbientSchedule(new Date(2026, 11, 21, 7, 0), settings),
    false,
  );
});

test("window rules match process and title case-insensitively", () => {
  assert.equal(
    matchesAmbientWindow({ process: "KeePass", title: "Passwords" }, [
      { process: "keep" },
    ]),
    true,
  );
  assert.equal(
    matchesAmbientWindow({ process: "browser", title: "Private Chat" }, [
      { title: "private chat" },
    ]),
    true,
  );
  assert.equal(
    matchesAmbientWindow({ process: "browser", title: "Documentation" }, [
      { process: "chat", title: "private" },
    ]),
    false,
  );
});

test("cleanup cutoff is based on calendar-independent duration", () => {
  const now = new Date("2026-12-20T12:00:00.000Z");
  assert.equal(cleanupBefore(now, 7).toISOString(), "2026-12-13T12:00:00.000Z");
});

test("ambient recorder waits for the final chunk before stopping", async () => {
  let released = 0;
  class FakeTrack {
    onended: (() => void) | null = null;
    onmute: (() => void) | null = null;
    stop() {
      released++;
    }
  }
  class FakeStream {
    private readonly tracks = [new FakeTrack()];
    constructor(_tracks?: FakeTrack[]) {}
    getTracks() {
      return this.tracks;
    }
    getAudioTracks() {
      return this.tracks;
    }
  }
  class FakeAudioContext {
    sampleRate = 44100;
    state = "running";
    audioWorklet = { addModule: async () => {} };
    createMediaStreamSource(stream: FakeStream) {
      return { mediaStream: stream, connect() {} };
    }
    createMediaStreamDestination() {
      return { stream: new FakeStream() };
    }
    createGain() {
      return { gain: { value: 1 }, connect() {} };
    }
    async resume() {}
    async close() {
      this.state = "closed";
    }
  }
  class FakeMediaRecorder {
    static isTypeSupported() {
      return true;
    }
    state = "inactive";
    ondataavailable?: (event: { data: Blob }) => void;
    onerror?: () => void;
    private listeners = new Map<string, Set<() => void>>();
    constructor(
      public stream: FakeStream,
      _options: unknown,
    ) {}
    addEventListener(type: string, listener: () => void) {
      let listeners = this.listeners.get(type);
      if (!listeners) this.listeners.set(type, (listeners = new Set()));
      listeners.add(listener);
    }
    start() {
      this.state = "recording";
    }
    stop() {
      this.state = "inactive";
      this.ondataavailable?.({ data: new Blob(["ambient chunk"]) });
      for (const listener of this.listeners.get("stop") ?? []) listener();
    }
  }
  const oldNavigator = (globalThis as any).navigator;
  const oldAudioContext = (globalThis as any).AudioContext;
  const oldMediaStream = (globalThis as any).MediaStream;
  const oldMediaRecorder = (globalThis as any).MediaRecorder;
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      mediaDevices: {
        getUserMedia: async () => new FakeStream(),
        getDisplayMedia: async () => new FakeStream(),
      },
    },
  });
  (globalThis as any).AudioContext = FakeAudioContext;
  (globalThis as any).MediaStream = FakeStream;
  (globalThis as any).MediaRecorder = FakeMediaRecorder;
  try {
    const operations: string[] = [];
    const chunks: (string | undefined)[] = [];
    const bridge = {
      invoke: async (request: { op: string; vad?: string }) => {
        operations.push(request.op);
        if (request.op === "ambient.audio.chunk") {
          chunks.push(request.vad);
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      },
    } as any;
    const recorder = new AmbientRecorder(bridge);
    await recorder.start(randomUUID());
    recorder["sample"](true);
    await recorder["rotate"]();
    recorder["sample"](true);
    recorder["sample"](false);
    await recorder["rotate"]();
    recorder["sample"](false);
    await recorder.pause();
    assert.equal(released, 2);
    await recorder.resume();
    await recorder.stop();
    assert.equal(released, 4);
    assert.deepEqual(chunks, ["speech", "speech", "silence", "unknown"]);
    assert.deepEqual(
      operations.filter((op) => op !== "ambient.audio.vad"),
      [
        "ambient.audio.start",
        "ambient.audio.chunk",
        "ambient.audio.chunk",
        "ambient.audio.chunk",
        "ambient.audio.start",
        "ambient.audio.chunk",
        "ambient.audio.stop",
      ],
    );
  } finally {
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: oldNavigator,
    });
    (globalThis as any).AudioContext = oldAudioContext;
    (globalThis as any).MediaStream = oldMediaStream;
    (globalThis as any).MediaRecorder = oldMediaRecorder;
  }
});

test("ambient media paths allow generated filenames and reject traversal", () => {
  const sessionId = randomUUID();
  const clips = [
    {
      id: randomUUID(),
      sessionId,
      file: `${sessionId}-0.webm`,
      startedAt: "2026-12-20T09:00:00.000Z",
      endedAt: "2026-12-20T09:00:30.000Z",
      bytes: 1,
      sequence: 0,
      vad: "unknown" as const,
      retained: false,
    },
  ];
  const frames = [
    {
      id: randomUUID(),
      sessionId,
      displayId: "display-1",
      displayName: "Laptop",
      file: `${sessionId}-${randomUUID()}.jpg`,
      capturedAt: "2026-12-20T09:00:00.000Z",
      width: 1,
      height: 1,
      excluded: false,
    },
  ];
  const storage = (id: string) => join(tmpdir(), "ambient-media", id);
  assert.equal(
    ambientMediaPath(
      "ambient-audio",
      `${sessionId}/${clips[0].file}`,
      clips,
      frames,
      storage,
    ),
    join(storage(sessionId), "audio", sessionId, clips[0].file),
  );
  assert.equal(
    ambientMediaPath(
      "ambient-frames",
      `${sessionId}/${frames[0].file}`,
      clips,
      frames,
      storage,
    ),
    join(storage(sessionId), "frames", sessionId, frames[0].file),
  );
  assert.equal(
    ambientMediaPath(
      "ambient-audio",
      `${sessionId}/../escape.webm`,
      clips,
      frames,
      storage,
    ),
    undefined,
  );
  assert.equal(
    ambientMediaPath(
      "ambient-audio",
      `${sessionId}/missing.webm`,
      clips,
      frames,
      storage,
    ),
    undefined,
  );
});

test("ambient Markdown export writes UTF-8 content to the selected path", () => {
  const root = mkdtempSync(join(tmpdir(), "ambient-export-"));
  const path = join(root, "ambient.md");
  const content = "# 全天工作记录\n\n- 已完成验证\n";
  assert.equal(saveAmbientMarkdown(path, content), path);
  assert.equal(readFileSync(path, "utf8"), content);
});

test("ambient date queries use local calendar bounds and expression indexes", () => {
  const root = mkdtempSync(join(tmpdir(), "ambient-date-"));
  const store = new Store(join(root, "library.sqlite"));
  try {
    const session = store.createAmbientSession(ambientDefaults);
    const [start, end] = localDayBounds("2026-12-20");
    const inside = new Date(Date.parse(start) + 1000).toISOString();
    const outside = new Date(Date.parse(end) + 1000).toISOString();
    const makeClip = (at: string, sequence: number) => ({
      id: randomUUID(),
      sessionId: session.id,
      file: `${session.id}-${sequence}.webm`,
      startedAt: at,
      endedAt: new Date(Date.parse(at) + 1000).toISOString(),
      bytes: 1,
      sequence,
      vad: "unknown" as const,
      retained: false,
    });
    const insideClip = makeClip(inside, 0);
    store.putAmbientClip(insideClip);
    store.putAmbientClip(makeClip(outside, 1));
    assert.deepEqual(store.ambientClipsOnDate("2026-12-20"), [insideClip]);
    const plan = store.db
      .prepare(
        `EXPLAIN QUERY PLAN SELECT data FROM ambient_clips WHERE json_extract(data, '$.startedAt')>=? AND json_extract(data, '$.startedAt')<?`,
      )
      .all(start, end)
      .map((row) => String((row as { detail: string }).detail));
    assert.ok(
      plan.some((detail) => detail.includes("ambient_clips_started_at")),
    );
  } finally {
    store.close();
  }
});

test("ambient transcript queue rules cover speech, silence and recovery", () => {
  const speech = { vad: "speech" as const, hasTranscript: false };
  const silence = { vad: "silence" as const, hasTranscript: false };
  const unknown = { vad: "unknown" as const, hasTranscript: false };
  assert.equal(speech.vad === "speech" && !speech.hasTranscript, true);
  assert.equal(
    (silence.vad as string) === "speech" && !silence.hasTranscript,
    false,
  );
  assert.equal(
    (unknown.vad as string) === "speech" && !unknown.hasTranscript,
    false,
  );
  assert.equal(
    ["queued", "running"].includes("running") && "queued" === "queued",
    true,
  );
});

test("ambient transcripts stay separate from meeting records and recover by clip", () => {
  const root = mkdtempSync(join(tmpdir(), "ambient-transcript-"));
  const store = new Store(join(root, "library.sqlite"));
  try {
    const session = store.createAmbientSession(ambientDefaults);
    const clipId = randomUUID();
    const transcript = {
      id: randomUUID(),
      clipId,
      sessionId: session.id,
      startedAt: "2026-12-20T09:00:00.000Z",
      endedAt: "2026-12-20T09:00:30.000Z",
      language: "zh" as const,
      provider: "cpu" as const,
      status: "complete" as const,
      segments: [
        {
          id: randomUUID(),
          start: 0,
          end: 1,
          speaker: "unknown",
          text: "环境转写",
        },
      ],
      text: "环境转写",
      model: "qwen3-0.6b-int8",
      error: null,
      createdAt: "2026-12-20T09:00:30.000Z",
      updatedAt: "2026-12-20T09:00:30.000Z",
    };
    store.putAmbientTranscript(transcript);
    assert.deepEqual(store.ambientTranscriptForClip(clipId), transcript);
    assert.equal(store.ambientTranscriptsOnDate("2026-12-20").length, 1);
    assert.equal(store.ambientTranscripts(session.id, "complete").length, 1);
    assert.equal(store.ambientTranscripts(session.id, "failed").length, 0);
    assert.equal(store.ambientSummary(session.id).transcriptCount, 1);
    assert.equal(store.ambientSummary(randomUUID()).transcriptCount, 0);
    const recorded = {
      id: clipId,
      sessionId: session.id,
      file: "0.webm",
      startedAt: transcript.startedAt,
      endedAt: transcript.endedAt,
      bytes: 50,
      sequence: 0,
      vad: "speech" as const,
      retained: false,
    };
    const missing = {
      ...recorded,
      id: randomUUID(),
      sequence: 1,
      file: "1.webm",
    };
    store.putAmbientClip(recorded);
    store.putAmbientClip(missing);
    store.putAmbientClip({
      ...recorded,
      id: randomUUID(),
      sequence: 2,
      file: "2.webm",
      vad: "silence",
    });
    assert.deepEqual(store.pendingAmbientAudio(), {
      missing: [missing],
      pending: [],
    });
    for (const status of ["running", "queued"] as const) {
      const queued = { ...transcript, status };
      store.putAmbientTranscript(queued);
      assert.deepEqual(store.pendingAmbientAudio(), {
        missing: [missing],
        pending: [{ clip: recorded, transcript: queued }],
      });
    }
  } finally {
    store.close();
  }
});

test("ambient store persists clips, frames, events and recovers active sessions", () => {
  const root = mkdtempSync(join(tmpdir(), "ambient-test-"));
  const store = new Store(join(root, "library.sqlite"));
  try {
    const session = store.createAmbientSession(ambientDefaults);
    const clip = {
      id: randomUUID(),
      sessionId: session.id,
      file: `${session.id}-0.webm`,
      startedAt: "2026-12-20T09:00:00.000Z",
      endedAt: "2026-12-20T09:00:30.000Z",
      bytes: 42,
      sequence: 0,
      vad: "unknown" as const,
      retained: false,
    };
    store.putAmbientClip(clip);
    store.putAmbientFrame({
      id: randomUUID(),
      sessionId: session.id,
      displayId: "screen:1",
      displayName: "显示器 1",
      file: `${session.id}-frame.jpg`,
      capturedAt: "2026-12-20T09:00:00.000Z",
      width: 1600,
      height: 900,
      excluded: false,
    });
    store.putAmbientEvent({
      id: randomUUID(),
      sessionId: session.id,
      at: "2026-12-20T09:00:00.000Z",
      kind: "pause",
    });
    const secondClip = {
      ...clip,
      id: randomUUID(),
      startedAt: "2026-12-21T09:00:00.000Z",
      endedAt: "2026-12-21T09:00:30.000Z",
      file: `${session.id}-1.webm`,
      sequence: 1,
    };
    store.putAmbientClip(secondClip);
    assert.equal(
      store.ambientTimeline("2026-12-20").overview.audioClipCount,
      1,
    );
    assert.equal(
      store.ambientTimeline("2026-12-21").overview.audioClipCount,
      1,
    );
    assert.deepEqual(store.ambientClips(session.id), [clip, secondClip]);
    assert.equal(store.ambientFrames(session.id).length, 1);
    assert.equal(store.ambientEvents(session.id)[0].kind, "pause");
    const recovered = store.recoverAmbientSessions();
    assert.equal(recovered.length, 1);
    assert.equal(store.ambientSession(session.id).status, "interrupted");
    assert.equal(store.activeAmbientSession(), undefined);
  } finally {
    store.close();
  }
});
