import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { ambientDefaults } from "../shared/ambient";
import { AmbientCandidateTracker } from "../shared/ambient-candidate";
import { Store } from "../electron/store";
import { Services } from "../electron/services";
import { createServer } from "node:http";
import { once } from "node:events";
import type { Settings } from "../shared/types";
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

async function remoteFixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "ambient-remote-"));
  const store = new Store(join(root, "library.sqlite"));
  const requests: { path: string; auth?: string; body: string }[] = [];
  const jobId = crypto.randomUUID();
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({
      path: req.url!,
      auth: req.headers.authorization,
      body: Buffer.concat(chunks).toString("latin1"),
    });
    if (req.headers.authorization === "Bearer wait") {
      server.emit("uploaded");
      return;
    }
    if (req.headers.authorization !== "Bearer test") {
      res.writeHead(401).end();
    } else if (req.url === "/jobs") {
      res.end(JSON.stringify({ id: jobId }));
    } else {
      res.end(
        JSON.stringify({
          status: "complete",
          segments: [
            {
              id: crypto.randomUUID(),
              start: 0,
              end: 1,
              speaker: "SPEAKER_00",
              text: "synthetic",
            },
          ],
        }),
      );
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const asrUrl = `http://127.0.0.1:${address.port}`;
  const prefs = {
    ...ambientDefaults,
    enabled: true,
    consent: true,
    transcriptionEnabled: true,
    remoteAsrUrl: asrUrl as string | undefined,
  };
  const config: Settings = {
    ambient: prefs,
    asrUrl,
    asrMode: "remote",
    asrProtocol: "openai",
    asrModel: "test-model",
    consent: true,
    baseUrl: asrUrl,
    model: "",
    contextBudget: 4096,
  };
  let key = "test";
  const services = new Services(
    store,
    root,
    () => config,
    () => key,
  );
  let localCalls = 0;
  const service = new AmbientService(
    store,
    () => root,
    () => config,
    () => {},
    {
      run: async () => {
        localCalls++;
        return { segments: [] };
      },
    },
    undefined,
    services.transcribeAmbient.bind(services),
  );
  const id = service.start().sessionId!;
  const audio = Buffer.concat([wavHeader(32000, 16000), Buffer.alloc(32000)]);
  let seq = 0;
  const append = () => {
    const start = new Date(1000 * seq).toISOString();
    return service.appendAudio(
      id,
      seq++,
      start,
      new Date(1000 * seq).toISOString(),
      audio,
      "speech",
    )!;
  };
  t.after(async () => {
    service.stop();
    service.cancelRemoteTranscriptions();
    await service["transcriptionTail"];
    server.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
    assert.equal(localCalls, 0);
  });
  return {
    service,
    store,
    append,
    requests,
    prefs,
    config,
    jobId,
    server,
    setKey: (value: string) => {
      key = value;
    },
  };
}

test("ambient OpenAI sends only a FLAC clip, fails closed on 401 and allows manual retry", async (t) => {
  const { service, store, append, requests, setKey } = await remoteFixture(t);
  setKey("invalid");
  const clip = append();
  await service["transcriptionTail"];
  const failed = store.ambientTranscriptForClip(clip.id)!;
  assert.equal(failed.status, "failed");
  assert.match(failed.error!, /401/);
  setKey("test");
  service.retryTranscript(failed.id);
  await service["transcriptionTail"];
  const result = store.ambientTranscriptForClip(clip.id)!;
  assert.equal(result.status, "complete");
  assert.equal(result.provider, "remote");
  assert.equal(result.model, "test-model");
  assert.equal(result.text, "synthetic");
  assert.equal(requests.length, 2);
  assert.equal(requests[1].path, "/v1/audio/transcriptions");
  assert.equal(requests[1].auth, "Bearer test");
  assert.match(requests[1].body, /audio\/flac\r\n\r\nfLaC/);
  assert.match(requests[1].body, /test-model/);
  assert.doesNotMatch(requests[1].body, /name="(context_info|prompt)"/);
});

test(
  "revocation cancels a pending response and blocks the next queued upload",
  { timeout: 15000 },
  async (t) => {
    const { service, store, append, server, setKey, requests } =
      await remoteFixture(t);
    setKey("wait");
    const received = once(server, "uploaded");
    const first = append();
    const second = append();
    await received;
    service.cancelRemoteTranscriptions();
    await service["transcriptionTail"];
    for (const clip of [first, second])
      assert.equal(store.ambientTranscriptForClip(clip.id)?.status, "failed");
    assert.equal(requests.length, 1);
  },
);

test(
  "a timed out ambient request leaves the queue available for the next clip",
  { timeout: 15000 },
  async (t) => {
    const { service, store, append, server, setKey } = await remoteFixture(t);
    const timeout = new AbortController();
    t.mock.method(AbortSignal, "timeout", () => timeout.signal);
    setKey("wait");
    const received = once(server, "uploaded");
    const first = append();
    await received;
    timeout.abort(new DOMException("Timed out", "TimeoutError"));
    await service["transcriptionTail"];
    assert.equal(store.ambientTranscriptForClip(first.id)?.status, "failed");
    t.mock.restoreAll();
    setKey("test");
    const next = append();
    await service["transcriptionTail"];
    assert.equal(store.ambientTranscriptForClip(next.id)?.status, "complete");
  },
);

test("ambient jobs protocol posts audio and fetches the remote segments", async (t) => {
  const { service, store, append, config, requests, jobId } =
    await remoteFixture(t);
  config.asrProtocol = "jobs";
  const clip = append();
  await service["transcriptionTail"];
  assert.deepEqual(
    requests.map((r) => r.path),
    ["/jobs", `/jobs/${jobId}`],
  );
  assert.match(requests[0].body, /name="audio"/);
  assert.equal(store.ambientTranscriptForClip(clip.id)?.text, "synthetic");
});

test("remote opt-in skips historical speech and interrupted uploads, and binds retry to its destination", async (t) => {
  const { service, store, append, prefs, requests } = await remoteFixture(t);
  prefs.transcriptionEnabled = false;
  const old = append();
  prefs.transcriptionEnabled = true;
  const clip = append();
  service.cancelRemoteTranscriptions();
  await service["transcriptionTail"];
  const interrupted = store.ambientTranscriptForClip(clip.id)!;
  assert.equal(interrupted.status, "failed");
  store.putAmbientTranscript({ ...interrupted, status: "running" });
  service.resumeTranscriptions();
  await service["transcriptionTail"];
  assert.equal(store.ambientTranscriptForClip(old.id), undefined);
  assert.equal(store.ambientTranscriptForClip(clip.id)?.status, "failed");
  store.putAmbientTranscript({
    ...interrupted,
    provider: "cpu",
    remoteUrl: undefined,
    protocol: undefined,
    status: "queued",
  });
  service.resumeTranscriptions();
  await service["transcriptionTail"];
  const local = store.ambientTranscriptForClip(clip.id)!;
  assert.equal(local.provider, "cpu");
  assert.equal(local.status, "failed");
  assert.throws(() => service.retryTranscript(local.id));
  store.putAmbientTranscript(interrupted);
  prefs.remoteAsrUrl = "http://127.0.0.1:12345";
  assert.throws(() => service.retryTranscript(interrupted.id));
  assert.equal(requests.length, 0);
});

test("ambient remote checks consent again after encoding, before upload", async (t) => {
  const { service, store, append, config, requests } = await remoteFixture(t);
  const clip = append();
  await new Promise((resolve) => setImmediate(resolve));
  config.consent = false;
  await service["transcriptionTail"];
  assert.equal(store.ambientTranscriptForClip(clip.id)?.status, "failed");
  assert.equal(requests.length, 0);
});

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
