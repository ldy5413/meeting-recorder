import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Store } from "../electron/store";
import { Services } from "../electron/services";
import {
  LocalAsr,
  type LocalAsrRunner,
  type LocalAsrRequest,
} from "../electron/local-asr";
import { contextOf } from "../shared/analysis";
import type { Job, Meeting, Settings } from "../shared/types";

const config: Settings = {
  asrMode: "local",
  asrUrl: "http://127.0.0.1:1",
  baseUrl: "http://127.0.0.1:1",
  model: "",
  contextBudget: 32768,
  consent: false,
};
const segment = () => ({
  id: randomUUID(),
  start: 0,
  end: 2,
  text: "Hello",
  speaker: "speaker-1",
});
async function settled(services: Services, id: string) {
  for (let i = 0; i < 200 && services.controllers.has(id); i++)
    await new Promise((r) => setTimeout(r, 5));
  assert.equal(services.controllers.has(id), false, "task did not finish");
  return services.store.get<Job>("jobs", id);
}
function fixture(runner: LocalAsrRunner, settings = config) {
  const root = mkdtempSync(join(tmpdir(), "local-asr-test-"));
  const store = new Store(join(root, "db.sqlite"));
  const m = store.createMeeting("local", null);
  m.audio = "recording.wav";
  m.status = "ready";
  m.context = {
    ...contextOf(),
    transcriptionLanguage: "en",
    keywords: ["project"],
  };
  store.put("meetings", m);
  const services = new Services(
    store,
    root,
    () => settings,
    () => {
      throw new Error("Local transcription requested a service secret");
    },
    runner,
  );
  return {
    store,
    m,
    services,
    close: () => {
      store.db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("post-recording transcription requires a saved recording and stays local with remote defaults", async () => {
  const settings: Settings = { ...config, asrMode: "remote" };
  const f = fixture(
    {
      async run(request) {
        assert.equal(request.language, "en");
        return { segments: [segment()] };
      },
    },
    settings,
  );
  try {
    f.m.status = "interrupted";
    f.store.put("meetings", f.m);
    assert.throws(() => f.services.start(f.m.id, "transcribeLocal"));
    assert.equal(f.store.all("jobs").length, 0);
    f.m.status = "ready";
    f.store.put("meetings", f.m);
    const job = f.services.start(f.m.id, "transcribeLocal");
    assert.equal((await settled(f.services, job.id)).status, "complete");
    assert.equal(job.kind, "transcribe");
    assert.deepEqual(job.transcription, {
      mode: "local",
      language: "en",
      protocol: "jobs",
    });
    assert.equal(settings.asrMode, "remote");
  } finally {
    f.close();
  }
});

test("a saved OpenAI protocol does not block local speaker repair", async () => {
  const f = fixture(
    {
      async run(request) {
        assert.equal(request.task, "speakers");
        return { segments: request.segments };
      },
    },
    { ...config, asrProtocol: "openai" },
  );
  try {
    f.m.segments = [segment()];
    f.store.put("meetings", f.m);
    const job = f.services.start(f.m.id, "speakers");
    assert.equal((await settled(f.services, job.id)).status, "complete");
  } finally {
    f.close();
  }
});

test("local routing needs no external consent/key and freezes language/context across retries", async () => {
  const seen: LocalAsrRequest[] = [];
  const f = fixture({
    async run(request) {
      seen.push(request);
      if (seen.length === 1) throw new Error("test failure");
      return { segments: [segment()] };
    },
  });
  try {
    const job = f.services.start(f.m.id, "transcribe");
    assert.equal((await settled(f.services, job.id)).status, "failed");
    const changed = f.store.get<Meeting>("meetings", f.m.id);
    changed.context = {
      ...contextOf(),
      transcriptionLanguage: "zh",
      keywords: ["changed"],
    };
    f.store.put("meetings", changed);
    f.services.retry(job.id);
    assert.equal((await settled(f.services, job.id)).status, "complete");
    assert.deepEqual(
      seen.map((r) => r.language),
      ["en", "en"],
    );
    assert.deepEqual(seen[1].keywords, ["project"]);
    assert.equal(f.store.get<Meeting>("meetings", f.m.id).version, 1);
    assert.equal(f.store.get<Job>("jobs", job.id).remoteId, null);
  } finally {
    f.close();
  }
});

test("cancelled local work cannot save a late transcript; a new Chinese job routes independently", async () => {
  let complete!: (value: { segments: ReturnType<typeof segment>[] }) => void;
  let language = "";
  const f = fixture({
    run(request) {
      language = request.language;
      return new Promise((resolve) => {
        complete = resolve;
      });
    },
  });
  try {
    f.m.context = contextOf();
    f.store.put("meetings", f.m);
    const job = f.services.start(f.m.id, "transcribe");
    assert.equal(language, "zh");
    await f.services.cancel(job.id);
    complete({ segments: [segment()] });
    assert.equal((await settled(f.services, job.id)).status, "cancelled");
    assert.equal(f.store.get<Meeting>("meetings", f.m.id).version, 0);
    assert.deepEqual(f.store.get<Meeting>("meetings", f.m.id).segments, []);
  } finally {
    f.close();
  }
});

function recording(runner: LocalAsrRunner) {
  const settings = {
    ...config,
    consent: true,
    visualConsent: true,
    model: "vision",
  };
  const f = fixture(runner, settings);
  f.m.video = {
    width: 320,
    height: 180,
    hasAudio: true,
    duration: 10,
    revision: 0,
    frames: [],
    extracted: true,
  };
  f.m.context!.reportLanguage = "en";
  f.store.put("meetings", f.m);
  return { ...f, settings };
}

test("combined analysis overlaps local ASR and vision but waits for both before using speech", async (t) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let transcribing = false,
    visuals = 0,
    calls = 0;
  const f = recording({
    async run() {
      transcribing = true;
      await gate;
      transcribing = false;
      return { segments: [segment()] };
    },
  });
  t.after(f.close);
  f.services.prepareVisuals = async (m) => {
    assert.ok(transcribing);
    visuals++;
    m.video!.revision++;
    f.store.put("meetings", m);
  };
  f.services.chat = async (_s, data: any) => {
    assert.ok(!transcribing);
    assert.equal(data.segments.length, 1);
    calls++;
    return { value: { claims: [] }, raw: '{"claims":[]}' };
  };
  const j = f.services.start(f.m.id, "transcribeAndAnalyze", true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(visuals, 1);
  assert.equal(calls, 0);
  release();
  const done = await settled(f.services, j.id);
  assert.equal(done.status, "complete", String(done.error));
  assert.equal(calls, 1);
  assert.equal(done.version, 1);
  const saved = f.store.activeMeeting(f.m.id);
  assert.equal(saved.segments.length, 1);
  assert.equal(saved.analyses[0].version, 1);
  assert.equal(saved.analyses[0].visual?.revision, 1);
  assert.throws(() => f.services.start(f.m.id, "transcribeAndAnalyze", true));
});

test("a failed combined checkpoint rolls back the transcript and leaves the job retryable", async (t) => {
  const f = recording({
    async run() {
      return { segments: [segment()] };
    },
  });
  t.after(f.close);
  f.services.chat = async () => ({
    value: { claims: [] },
    raw: '{"claims":[]}',
  });
  f.store.db.exec(`CREATE TEMP TRIGGER fail_checkpoint BEFORE UPDATE ON jobs
    WHEN json_extract(NEW.data, '$.version') = 1 AND json_extract(NEW.data, '$.status') = 'running'
    BEGIN SELECT RAISE(ABORT, 'checkpoint failed'); END`);
  const j = f.services.start(f.m.id, "transcribeAndAnalyze", false);
  const failed = await settled(f.services, j.id);
  assert.match(failed.error!, /checkpoint failed/);
  assert.equal(f.store.activeMeeting(f.m.id).version, 0);
  assert.equal(failed.version, 0);
  assert.equal(failed.transcription?.mode, "local");
  f.store.db.exec("DROP TRIGGER fail_checkpoint");
  f.services.retry(j.id);
  const done = await settled(f.services, j.id);
  assert.equal(done.status, "complete", done.error ?? "");
  assert.equal(done.version, 1);
  assert.equal(done.transcription, undefined);
});

test("a failed vision branch keeps the completed transcript and retries vision alone", async (t) => {
  let runs = 0,
    visuals = 0;
  const f = recording({
    async run() {
      runs++;
      await new Promise((resolve) => setImmediate(resolve));
      return { segments: [segment()] };
    },
  });
  t.after(f.close);
  f.services.prepareVisuals = async () => {
    if (!visuals++) throw Error("vision offline");
  };
  f.services.chat = async () => ({
    value: { claims: [] },
    raw: '{"claims":[]}',
  });
  const j = f.services.start(f.m.id, "transcribeAndAnalyze", true);
  const failed = await settled(f.services, j.id);
  assert.equal(failed.error, "vision offline");
  assert.equal(failed.version, 1);
  f.services.retry(j.id);
  assert.equal((await settled(f.services, j.id)).status, "complete");
  assert.equal(runs, 1);
  assert.equal(visuals, 2);
});

test("combined work requires explicit local mode and consent; cancellation stops both branches", async (t) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const signals: AbortSignal[] = [];
  const f = recording({
    async run(r) {
      signals.push(r.signal);
      await gate;
      return { segments: [segment()] };
    },
  });
  t.after(f.close);
  f.services.prepareVisuals = async (_m, _j, signal) => {
    signals.push(signal);
    await gate;
  };
  f.settings.visualConsent = false;
  assert.throws(() => f.services.start(f.m.id, "transcribeAndAnalyze", true));
  f.settings.visualConsent = true;
  f.settings.asrMode = "remote";
  assert.throws(() => f.services.start(f.m.id, "transcribeAndAnalyze", true));
  f.settings.asrMode = "local";
  const job = f.services.start(f.m.id, "transcribeAndAnalyze", true);
  await f.services.cancel(job.id);
  release();
  assert.equal((await settled(f.services, job.id)).status, "cancelled");
  assert.equal(signals.length, 2);
  assert.ok(signals.every((s) => s.aborted));
  assert.equal(f.store.activeMeeting(f.m.id).version, 0);
  const plain = f.services.start(f.m.id, "transcribe");
  assert.equal((await settled(f.services, plain.id)).status, "complete");
  assert.equal(signals.length, 3);
});

test("ASR failure aborts and drains pending vision before allowing a retry", async (t) => {
  const f = recording({
    async run() {
      throw Error("speech failed");
    },
  });
  t.after(f.close);
  let drained = false;
  f.services.prepareVisuals = async (_m, _j, signal) => {
    await new Promise((resolve) =>
      signal.addEventListener("abort", resolve, { once: true }),
    );
    await new Promise((resolve) => setImmediate(resolve));
    drained = true;
  };
  const j = f.services.start(f.m.id, "transcribeAndAnalyze", true);
  assert.equal((await settled(f.services, j.id)).error, "speech failed");
  assert.ok(drained);
  f.store.saveTranscript(f.m.id, 0, [segment()], {});
  assert.throws(() => f.services.retry(j.id), /版本已改变/);
});

test("missing bundled components fail clearly without leaving a transcript", async () => {
  const runner = new LocalAsr(
    join(tmpdir(), randomUUID()),
    join(tmpdir(), randomUUID()),
  );
  const f = fixture(runner);
  try {
    const job = f.services.start(f.m.id, "transcribe");
    const done = await settled(f.services, job.id);
    assert.equal(done.status, "failed");
    assert.match(done.error!, /本地转写组件不完整/);
    assert.equal(f.store.get<Meeting>("meetings", f.m.id).version, 0);
  } finally {
    f.close();
  }
});
