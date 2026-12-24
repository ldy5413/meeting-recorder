import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { Store } from "../electron/store";
import { generateAmbientDailySummary } from "../electron/ambient-summary";
import { ambientDefaults } from "../shared/ambient";
import { populateEvents } from "../electron/ambient-event-summary";
import type { Services } from "../electron/services";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "ambient-summary-"));
  const store = new Store(join(root, "library.sqlite"));
  const session = store.createAmbientSession(ambientDefaults);
  store.finishAmbientSession(session.id);
  const audioDir = join(root, "ambient", "audio", session.id);
  mkdirSync(audioDir, { recursive: true });
  const file = `${session.id}-0.webm`;
  writeFileSync(join(audioDir, file), Buffer.from("audio"));
  const at = new Date().toISOString();
  store.putAmbientClip({
    id: randomUUID(),
    sessionId: session.id,
    file,
    startedAt: at,
    endedAt: at,
    bytes: 5,
    sequence: 0,
    vad: "speech",
    retained: false,
  });
  return { root, store, date: new Date().toLocaleDateString("sv-SE") };
}

test("event summaries use only explicitly permitted evidence, verify quotes, and cache unchanged events", async (t) => {
  const { store, date } = fixture();
  t.after(() => store.close());
  const [clip] = store.ambientClipsOnDate(date);
  const activity = {
    app: "Code",
    title: "private project",
    idleSeconds: 0,
    call: false,
  };
  store.putAmbientClip({ ...clip, activity });
  store.putAmbientTranscript({
    id: randomUUID(),
    clipId: clip.id,
    sessionId: clip.sessionId,
    startedAt: clip.startedAt,
    endedAt: clip.endedAt,
    language: "zh",
    provider: "cpu",
    status: "complete",
    segments: [],
    text: "private transcript",
    model: "local",
    error: null,
    createdAt: clip.startedAt,
    updatedAt: clip.endedAt,
  });
  const prefs = {
    consent: true,
    contextBudget: 4096,
    ambient: {
      ...ambientDefaults,
      captureWindowTitles: true,
      shareTranscripts: true,
    },
  };
  const calls: string[] = [];
  let quote = "private project";
  const services = {
    config: () => prefs,
    chat: async (_prompt: string, data: unknown) => {
      calls.push(JSON.stringify(data));
      return {
        value: {
          events: [
            { id: 0, title: "Inspect project", text: "Check file", quote },
          ],
        },
      };
    },
  } as unknown as Services;
  async function read(generate = false) {
    const timeline = store.ambientTimeline(date);
    await populateEvents(store, services, timeline, generate);
    return timeline.events![0];
  }
  assert.equal((await read(true)).canSummarize, undefined);
  prefs.ambient.shareEventTitles = true;
  assert.equal((await read()).titles[0], "private project");
  assert.equal(calls.length, 0);
  assert.equal((await read(true)).summary?.title, "Inspect project");
  assert.match(calls[0], /private project/);
  assert.doesNotMatch(calls[0], /Code|webm|private transcript|sessionId/);
  assert.ok((await read(true)).summary);
  assert.equal(calls.length, 1);
  store.putAmbientClip({
    ...clip,
    activity: { ...activity, title: "changed project" },
  });
  assert.equal((await read()).summary, undefined);
  await assert.rejects(read(true), /引文/);
  assert.equal((await read()).summary, undefined);
  prefs.ambient.shareEventTitles = false;
  prefs.ambient.shareEventTranscripts = true;
  quote = "private transcript";
  assert.ok((await read(true)).summary);
  assert.match(calls[2], /private transcript/);
  assert.doesNotMatch(calls[2], /changed project/);
  prefs.consent = false;
  assert.equal((await read(true)).summary, undefined);
  assert.equal(calls.length, 3);
});

test("daily summary sends structured metadata, validates and persists content", async () => {
  const { store, date } = fixture();
  const calls: unknown[] = [];
  const prefs = {
    consent: true,
    contextBudget: 32768,
    ambient: { ...ambientDefaults },
  };
  const [clip] = store.ambientClipsOnDate(date);
  store.putAmbientClip({
    ...clip,
    activity: {
      app: "Orca",
      title: "private title",
      idleSeconds: 0,
      call: false,
    },
  });
  store.putAmbientTranscript({
    id: randomUUID(),
    clipId: clip.id,
    sessionId: clip.sessionId,
    startedAt: clip.startedAt,
    endedAt: clip.endedAt,
    language: "zh",
    provider: "cpu",
    status: "complete",
    segments: [],
    text: "private transcript",
    model: "local",
    error: null,
    createdAt: clip.startedAt,
    updatedAt: clip.endedAt,
  });
  const services = {
    config: () => prefs,
    chat: async (_system: string, data: unknown) => {
      calls.push(data);
      return {
        raw: "{}",
        value: {
          overview: "今天有一段语音活动",
          timeline: ["记录到一段语音片段"],
          accomplishments: [],
          todos: [],
          blockers: [],
          meetings: [],
          limitations: ["没有会议转写"],
        },
      };
    },
  } as any;
  try {
    const first = await generateAmbientDailySummary(store, services, date);
    assert.equal(first.source.clipCount, 1);
    assert.equal(store.ambientDailySummary(date)?.id, first.id);
    assert.equal(calls.length, 1);
    const sent = calls[0] as any;
    assert.equal(sent.ambient.periods.length, 1);
    assert.equal(sent.ambient.frameCount, 0);
    assert.doesNotMatch(JSON.stringify(sent), /audio|private|Orca/);
    const second = await generateAmbientDailySummary(store, services, date);
    assert.equal(second.id, first.id);
    assert.equal(calls.length, 1);
    store.putAmbientClip({ ...clip, id: randomUUID(), sequence: 1 });
    const updated = await generateAmbientDailySummary(store, services, date);
    assert.equal(updated.id, first.id);
    assert.equal(updated.source.clipCount, 2);
    assert.equal(calls.length, 2);
    prefs.ambient.shareTranscripts = true;
    await generateAmbientDailySummary(store, services, date);
    assert.match(JSON.stringify(calls[2]), /private transcript/);
    assert.doesNotMatch(JSON.stringify(calls[2]), /private title|Orca/);
  } finally {
    store.close();
  }
});
