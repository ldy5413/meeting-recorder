import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { ambientDefaults } from "../shared/ambient";
import { AmbientCandidateTracker } from "../shared/ambient-candidate";
import { Store } from "../electron/store";
import { wavHeader } from "../electron/audio";

// Keep the session locked: no desktop or real audio input, only synthetic pre-lock chunks.
const hooks = registerHooks({
  resolve(name, context, next) {
    if (name !== "electron") return next(name, context);
    return {
      shortCircuit: true,
      url: "data:text/javascript,export const desktopCapturer={},nativeImage={},powerMonitor={getSystemIdleState:()=>'locked',getSystemIdleTime:()=>0}",
    };
  },
});
const { AmbientService } = await import("../electron/ambient");
hooks.deregister();

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "ambient-service-"));
  const store = new Store(join(root, "library.sqlite"));
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  const service = new AmbientService(
    store,
    () => root,
    () => ({ ambient: { ...ambientDefaults, transcriptionEnabled: true } }),
    () => {},
    {
      run: async () => {
        await waiting;
        return { segments: [] };
      },
    },
  );
  const id = service.start().sessionId!;
  t.after(async () => {
    service.stop();
    release();
    await service["transcriptionTail"];
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const at = (ms: number) => new Date(Date.UTC(2020, 1, 1) + ms).toISOString();
  return { root, store, service, release, id, at };
}

test("a manual pause survives an interrupted session until explicit restart", (t) => {
  const { service, id } = fixture(t);
  service.pause();
  service.audioError(id, "synthetic failure");
  assert.equal(service.state().sessionId, null);
  assert.equal(service.manuallyPaused, true);
  service.start();
  assert.equal(service.manuallyPaused, false);
});

test("a privacy boundary rejects overlapping PCM even if its calendar end is earlier", (t) => {
  const { service, store, id, at } = fixture(t);
  const start = Number(process.hrtime.bigint()) / 1e6 - 5000;
  service.pause();
  service.appendAudio(id, 0, at(0), at(1000), Buffer.from([1]), "speech", {
    start,
    end: Number(process.hrtime.bigint()) / 1e6 + 5000,
  });
  assert.equal(store.ambientClips(id).length, 0);
  assert.equal(store.ambientTranscripts(id).length, 0);
});

test("stopping capture during a meeting cancels automatic resume", (t) => {
  const { service } = fixture(t);
  service.setMeetingActive(true);
  assert.equal(service.state().resumeAfterMeeting, true);
  service.stop();
  assert.equal(service.state().resumeAfterMeeting, false);
  service.setMeetingActive(false);
  assert.equal(service.state().sessionId, null);
  assert.equal(service.state().status, "off");
});

test("only chunks containing speech queue ASR and pending work blocks maintenance after stop", async (t) => {
  const { store, service, release, id, at } = fixture(t);
  const states = ["unknown", "speech", "speech", "silence"] as const;
  for (const [seq, vad] of states.entries()) {
    if (seq === 1) service.setVad(id, "speech");
    service.appendAudio(
      id,
      seq,
      at(seq * 1000),
      at((seq + 1) * 1000),
      Buffer.from([1]),
      vad,
    );
  }
  service.stop();
  const clips = store.ambientClips(id);
  assert.deepEqual(
    clips.map((clip) => clip.vad),
    states,
  );
  assert.deepEqual(
    store
      .ambientTranscripts()
      .map((x) => x.clipId)
      .sort(),
    [clips[1].id, clips[2].id].sort(),
  );
  assert.equal(service.busy, true);
  assert.deepEqual(service.summary(), {
    sessionId: id,
    audioClipCount: 4,
    screenshotCount: 0,
    transcriptCount: 0,
    totalBytes: 4,
    lastAudioAt: at(4000),
    lastScreenshotAt: null,
  });
  release();
  await service["transcriptionTail"];
  assert.equal(service.busy, false);
});

test("late confirmation trims both ends of a short call and excludes unrelated frames", async (t) => {
  const { root, store, service, id, at } = fixture(t);
  const data = Buffer.concat([wavHeader(96000, 48000), Buffer.alloc(96000, 1)]);
  service.appendAudio(id, 0, at(0), at(1000), data, "silence");
  service.stop();
  for (const ms of [100, 500, 900]) {
    store.putAmbientFrame({
      id: crypto.randomUUID(),
      sessionId: id,
      capturedAt: at(ms),
      file: `${ms}.jpg`,
      displayId: "1",
      displayName: "test",
      width: 1,
      height: 1,
      excluded: false,
    });
  }
  const tracker = new AmbientCandidateTracker();
  tracker.callStarted(at(250)).sessionId = id;
  tracker.callEnded(at(750));
  service.restoreCandidate(tracker.candidate);
  const meeting = await service.confirmCandidate();
  const source = meeting.ambientSource!;
  assert.equal(source.bufferStart, at(250));
  assert.equal(source.bufferEnd, at(750));
  assert.deepEqual(
    source.frames.map((frame) => frame.capturedAt),
    [at(500)],
  );
  assert.equal(
    readFileSync(join(root, "audio", meeting.audio!)).length,
    44 + 48000,
  );
  const candidate = store.ambientCandidates()[0];
  assert.equal(candidate.bufferEnd, at(750));
  assert.notEqual(candidate.confirmedAt, candidate.bufferEnd);
});
