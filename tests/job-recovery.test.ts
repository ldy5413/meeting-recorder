import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { wavHeader } from "../electron/audio";
import { Store } from "../electron/store";
import { Services } from "../electron/services";
import { serviceKey } from "../electron/job-recovery";
import { openAiRetry } from "../electron/asr-openai";
import { contextOf } from "../shared/analysis";
import { currentMinutes } from "../shared/minutes";
import type { Job, Settings } from "../shared/types";
import { minutesFixture } from "./minutes-fixture";

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "job-recovery-"));
  const store = new Store(join(dir, "library.sqlite"));
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const meeting = store.createMeeting("Synthetic recording", null);
  meeting.audio = "test.wav";
  meeting.status = "ready";
  meeting.context = { ...contextOf(), reportLanguage: "zh-CN" };
  store.put("meetings", meeting);
  writeFileSync(
    join(dir, meeting.audio),
    Buffer.concat([wavHeader(32000, 16000), Buffer.alloc(32000)]),
  );
  const segment = {
    id: randomUUID(),
    speaker: "s",
    text: "讨论了接口验证。",
    start: 0,
    end: 3,
  };
  const config: Settings = {
    asrMode: "remote",
    consent: true,
    baseUrl: "http://localhost",
    asrUrl: "http://localhost",
    model: "fixture",
    contextBudget: 30000,
  };
  let local = 0;
  const services = new Services(
    store,
    dir,
    () => config,
    () => "",
    {
      async run() {
        local++;
        return { segments: [segment] };
      },
    },
  );
  const until = async (
    done: () => boolean = () => !services.controllers.size,
  ) => {
    const deadline = Date.now() + 10000;
    while (!done()) {
      assert.ok(Date.now() < deadline, "task timed out");
      await wait(5);
    }
  };
  return {
    store,
    config,
    services,
    meeting,
    until,
    segment,
    local: () => local,
  };
}

for (const mode of ["local", "remote"] as const) {
  test(`recording to ${mode} speech, independently repaired summary and evidence review`, async (t) => {
    const f = fixture(t);
    f.config.asrMode = mode;
    f.config.consent = false;
    assert.throws(
      () => f.services.start(f.meeting.id, "recordingMinutes"),
      /确认/,
    );
    f.config.consent = true;
    const remoteId = randomUUID(),
      keys: string[] = [];
    let polls = 0,
      drafts = 0;
    const stages: string[] = [];
    t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
      if (String(url).endsWith("/jobs")) {
        keys.push(new Headers(init.headers).get("Idempotency-Key")!);
        if (keys.length === 1) return new Response("busy", { status: 503 });
        return Response.json({ id: remoteId });
      }
      if (String(url).endsWith(`/jobs/${remoteId}`)) {
        if (!polls++) throw new TypeError("fetch failed");
        return Response.json({ status: "complete", segments: [f.segment] });
      }
      const request = JSON.parse(String(init.body));
      assert.equal(request.model, "fixture");
      const data = JSON.parse(request.messages[1].content);
      assert.ok(!data.frames);
      let value;
      if (data.minutesTask) {
        stages.push(data.minutesTask);
        if (data.minutesTask === "compose" && ++drafts < 3)
          value = { sections: [] };
        else {
          if (data.minutesTask === "compose") {
            assert.ok(data.repairErrors.length);
            assert.equal(data.invalidOutput, undefined);
          }
          value = minutesFixture(data)!.value;
        }
      } else if (data.proposedClaims)
        value = { reviews: [{ index: 0, supported: true, reason: "direct" }] };
      else if (data.sections) value = { supported: true };
      else if (data.claims)
        value = { sections: [{ title: "讨论", claimIndices: [0] }] };
      else
        value = {
          claims: [
            {
              kind: "topic",
              text: f.segment.text,
              owner: null,
              due: null,
              targetId: null,
              change: "new",
              evidence: [
                { segmentId: data.segments[0].id, sourceId: "speech:0" },
              ],
            },
          ],
        };
      return Response.json({
        choices: [
          {
            finish_reason: "stop",
            message: { content: JSON.stringify(value) },
          },
        ],
      });
    });
    const job = f.services.start(f.meeting.id, "recordingMinutes", true);
    await f.until();
    const saved = f.store.all<Job>("jobs");
    assert.deepEqual(
      saved.map((j) => j.error),
      [null, null],
    );
    assert.deepEqual(stages, [
      "agenda",
      "compose",
      "compose",
      "compose",
      "support",
      "coverage",
    ]);
    assert.deepEqual(keys, mode === "remote" ? [job.id, job.id] : []);
    assert.equal(f.local(), mode === "local" ? 1 : 0);
    assert.equal(polls, mode === "remote" ? 2 : 0);
    const meeting = f.store.activeMeeting(f.meeting.id);
    assert.equal(meeting.version, 1);
    assert.deepEqual(meeting.segments, [f.segment]);
    assert.equal(
      currentMinutes(meeting)?.content.sections[0].items[0].text,
      f.segment.text,
    );
    assert.equal(saved[1].modelRepairs, 1);
  });
}

test("an outage during chapter layout preserves verified facts without calling the unavailable service again", async (t) => {
  const f = fixture(t);
  f.config.asrMode = "local";
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: URL, init: RequestInit) => {
    const data = JSON.parse(JSON.parse(String(init.body)).messages[1].content);
    if (data.claims) {
      requests.push("layout");
      return new Response("outage", {
        status: 503,
        headers: { "Retry-After": "600" },
      });
    }
    requests.push(data.proposedClaims ? "review" : "extract");
    const value = data.proposedClaims
      ? { reviews: [{ index: 0, supported: true, reason: "speech" }] }
      : {
          claims: [
            {
              kind: "topic",
              text: f.segment.text,
              owner: null,
              due: null,
              targetId: null,
              change: "new",
              evidence: [{ segmentId: "S1", sourceId: "speech:0" }],
            },
          ],
        };
    return Response.json({
      choices: [
        { message: { content: JSON.stringify(value) }, finish_reason: "stop" },
      ],
    });
  });
  f.services.start(f.meeting.id, "recordingMinutes");
  await f.until();
  assert.deepEqual(requests, ["extract", "review", "layout"]);
  const saved = f.store.activeMeeting(f.meeting.id);
  assert.equal(saved.analyses[0].claims[0].text, f.segment.text);
  assert.equal(currentMinutes(saved), undefined);
  const [analysis, minutes] = f.store.all<Job>("jobs");
  assert.equal(analysis.status, "complete");
  assert.equal(minutes.status, "failed");
  assert.match(minutes.error!, /503/);
  assert.equal(minutes.sourceAnalysisId, saved.analyses[0].id);
});

test("switching ASR paths blocks polling, retry and remote cancellation with the new key", async (t) => {
  const f = fixture(t);
  const remoteId = randomUUID();
  const requests: string[] = [];
  f.config.asrUrl = "http://localhost/a";
  f.services.secret = () => "key-a";
  t.mock.method(globalThis, "fetch", async (_url: URL, init: RequestInit) => {
    requests.push(new Headers(init.headers).get("Authorization")!);
    f.config.asrUrl = "http://localhost/b";
    f.services.secret = () => "key-b";
    return init.method === "POST"
      ? Response.json({ id: remoteId })
      : new Response("denied", { status: 401 });
  });
  const job = f.services.start(f.meeting.id, "transcribe");
  await f.until();
  const failed = f.store.get<Job>("jobs", job.id);
  assert.equal(failed.remoteId, remoteId);
  assert.deepEqual(requests, ["Bearer key-a"]);
  assert.match(failed.error!, /请新建任务/);
  assert.throws(() => f.services.retry(job.id), /请新建任务/);
  await f.services.cancel(job.id);
  const cancelled = f.store.get<Job>("jobs", job.id);
  assert.equal(cancelled.status, "cancelled");
  assert.match(cancelled.error!, /远程取消未确认/);
  assert.deepEqual(requests, ["Bearer key-a"]);
});

test("retry accepts trailing slashes on the same ASR endpoint", async (t) => {
  const f = fixture(t);
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    if (++calls === 1) return Response.json({ id: randomUUID() });
    if (calls === 2) return new Response("denied", { status: 401 });
    return Response.json({ status: "complete", segments: [f.segment] });
  });
  const job = f.services.start(f.meeting.id, "transcribe");
  await f.until();
  f.config.asrUrl += "/";
  f.services.retry(job.id);
  await f.until();
  assert.equal(calls, 3);
  assert.equal(f.store.get<Job>("jobs", job.id).status, "complete");
});

test("OpenAI ASR rechecks the service address after a busy response", async (t) => {
  const f = fixture(t);
  f.config.asrProtocol = "openai";
  f.config.asrModel = "fixture";
  const previous = openAiRetry.busy;
  openAiRetry.busy = [1];
  t.after(() => {
    openAiRetry.busy = previous;
  });
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    f.config.asrUrl = "http://localhost:9090";
    return new Response("busy", { status: 429 });
  });
  const job = f.services.start(f.meeting.id, "transcribe");
  await f.until();
  assert.equal(calls, 1);
  assert.match(f.store.get<Job>("jobs", job.id).error!, /请新建任务/);
});

test("OpenAI ASR with no usable segments preserves the corrected transcript", async (t) => {
  const f = fixture(t);
  f.config.asrProtocol = "openai";
  f.config.asrModel = "fixture";
  const saved = f.store.saveTranscript(f.meeting.id, 0, [f.segment], {});
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({
      segments: [
        { start: 0, end: 1, text: "   " },
        { start: 2, end: 1, text: "时间倒置" },
      ],
    }),
  );
  const job = f.services.start(f.meeting.id, "transcribe");
  await f.until();
  const failed = f.store.get<Job>("jobs", job.id);
  assert.equal(failed.status, "failed");
  assert.match(failed.error!, /未返回有效分段/);
  const current = f.store.activeMeeting(f.meeting.id);
  assert.equal(current.version, saved.version);
  assert.deepEqual(current.segments, saved.segments);
});

test("local speaker repair ignores a previously selected OpenAI protocol", async (t) => {
  const f = fixture(t);
  f.config.asrProtocol = "openai";
  f.config.asrMode = "local";
  f.store.saveTranscript(f.meeting.id, 0, [f.segment], {});
  const job = f.services.start(f.meeting.id, "speakers");
  await f.until();
  assert.equal(f.local(), 1);
  assert.equal(f.store.get<Job>("jobs", job.id).status, "complete");
});

test("startup resumes only matching interrupted jobs and polls without uploading", async (t) => {
  const f = fixture(t);
  const original: Job = {
    id: randomUUID(),
    meetingId: f.meeting.id,
    kind: "transcribe",
    status: "running",
    step: "等待转录",
    error: null,
    version: 0,
    remoteUrl: f.config.asrUrl,
    remoteId: randomUUID(),
    created: new Date().toISOString(),
    snapshot: f.store.snapshot(f.meeting),
    transcription: { mode: "remote", language: "zh" },
    resume: { services: serviceKey(f.config), projectId: null },
  };
  let polls = 0;
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    polls++;
    assert.equal(String(url), `http://localhost/jobs/${original.remoteId}`);
    assert.equal(init.method, undefined);
    return Response.json({ status: "complete", segments: [f.segment] });
  });
  for (const change of [
    { resume: undefined },
    { version: 2 },
    { remoteUrl: "http://localhost:9090" },
    { status: "cancelled" },
    { status: "failed" },
  ]) {
    f.store.put("jobs", { ...original, ...change });
    f.services.resumeInterrupted(f.store.recover());
    await f.until();
    assert.equal(polls, 0);
  }
  f.config.consent = false;
  f.store.put("jobs", original);
  f.services.resumeInterrupted(f.store.recover());
  await f.until();
  assert.equal(polls, 0);
  f.config.consent = true;
  f.store.put("jobs", original);
  f.services.resumeInterrupted(f.store.recover());
  await f.until();
  assert.equal(polls, 1);
  assert.equal(f.store.get<Job>("jobs", original.id).status, "complete");
  assert.equal(f.store.activeMeeting(f.meeting.id).version, 1);
});

test("auth errors stop immediately and cancelling Retry-After does not resend", async (t) => {
  const f = fixture(t);
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    if (++calls === 1) return new Response("no", { status: 401 });
    return new Response("wait", {
      status: 429,
      headers: { "Retry-After": "60" },
    });
  });
  const j = f.services.start(f.meeting.id, "transcribe");
  await f.until();
  assert.equal(calls, 1);
  assert.match(f.store.get<Job>("jobs", j.id).error!, /401/);
  f.services.retry(j.id);
  await f.until(
    () => f.store.get<Job>("jobs", j.id).step === "正在自动恢复服务连接",
  );
  await f.services.cancel(j.id);
  await f.until();
  assert.equal(calls, 2);
  assert.equal(f.store.get<Job>("jobs", j.id).status, "cancelled");
});
