import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { Store } from "../electron/store";
import { generateAmbientDailySummary } from "../electron/ambient-summary";
import { ambientDefaults } from "../shared/ambient";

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
