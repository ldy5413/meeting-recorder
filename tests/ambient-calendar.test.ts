import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Store } from "../electron/store";
import { activityCalendar, screenChanged } from "../shared/ambient-calendar";
import {
  ambientDefaults,
  ambientShift,
  captureMode,
  type AmbientClip,
} from "../shared/ambient";

const at = (minutes: number) =>
  new Date(2026, 11, 23, 0, minutes).toISOString();
function clip(
  sessionId: string,
  sequence: number,
  activity?: AmbientClip["activity"],
): AmbientClip {
  return {
    id: randomUUID(),
    sessionId,
    sequence,
    activity,
    vad: "speech",
    bytes: 10,
    retained: false,
    file: `${sessionId}-${sequence}.webm`,
    startedAt: at(600 + sequence),
    endedAt: at(601 + sequence),
  };
}

test("idle threshold, meeting exception, manual pause and exclusion precedence", () => {
  assert.equal(captureMode(false, false, false, 299, false), "recording");
  assert.equal(captureMode(false, false, false, 300, false), "idle");
  assert.equal(captureMode(false, false, false, 360, true), "recording");
  assert.equal(captureMode(false, true, false, 360, true), "locked");
  assert.equal(captureMode(false, false, true, 360, true), "excluded");
  assert.equal(captureMode(true, false, false, 0, false), "paused");
  assert.equal(captureMode(false, false, false, 0, false), "recording");
});

test("manual stop key survives midnight only in the same overnight shift", () => {
  const settings = {
    ...ambientDefaults,
    workdays: [5],
    workStart: "22:00",
    workEnd: "06:00",
  };
  const friday = ambientShift(new Date(2026, 11, 25, 23), settings);
  assert.ok(friday);
  assert.equal(ambientShift(new Date(2026, 11, 26, 4), settings), friday);
  assert.equal(ambientShift(new Date(2026, 11, 26, 6), settings), null);
  assert.equal(ambientShift(new Date(2026, 11, 25, 4), settings), null);
  assert.notEqual(ambientShift(new Date(2027, 0, 1, 23), settings), friday);
});

test("many clips collapse into task intervals; passive, unknown and static time is not work", (t) => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const { id } = store.createAmbientSession(ambientDefaults);
  for (let i = 0; i < 240; i++)
    store.putAmbientClip(
      clip(
        id,
        i,
        i < 60
          ? {
              app: "Orca",
              idleSeconds: i >= 55 ? 90 : 0,
              call: false,
              title: i < 25 ? "A" : "B",
            }
          : undefined,
      ),
    );
  const timeline = store.ambientTimeline("2026-12-23");
  assert.equal(timeline.overview.workSeconds, 55 * 60);
  assert.equal(timeline.overview.capturedSeconds, 240 * 60);
  const periods = activityCalendar(timeline.blocks);
  assert.deepEqual(
    periods.map((p) => p.kind),
    ["active", "active", "quiet", "unknown"],
  );
  assert.equal(periods[0].evidence.length, 25);
  assert.deepEqual(activityCalendar(timeline.blocks), periods);
});

test("rapid application changes group into quarter hours without losing evidence or absorbing a call", (t) => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const { id } = store.createAmbientSession(ambientDefaults);
  for (let i = 0; i < 63; i++)
    store.putAmbientClip(
      clip(id, i, {
        app: i % 2 ? "Orca" : "Chrome",
        idleSeconds: 0,
        call: i >= 30 && i < 33,
      }),
    );
  const periods = activityCalendar(store.ambientTimeline("2026-12-23").blocks);
  assert.deepEqual(
    periods.map((a) => a.kind),
    ["active", "active", "call", "active", "active"],
  );
  assert.deepEqual(periods[0].apps, ["Chrome", "Orca"]);
  assert.equal(periods.flatMap((a) => a.evidence).length, 63);
});

test("short switches cannot merge through privacy pauses or meeting candidates", (t) => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const { id } = store.createAmbientSession(ambientDefaults);
  for (const [i, app] of ["Chrome", "Code", "Orca"].entries()) {
    store.putAmbientClip(clip(id, i, { app, idleSeconds: 0, call: false }));
  }
  for (const kind of ["excluded", "included"] as const)
    store.putAmbientEvent({
      id: randomUUID(),
      sessionId: id,
      kind,
      at: at(601),
    });
  store.putAmbientCandidate({
    id: randomUUID(),
    sessionId: id,
    startedAt: at(602),
    endedAt: null,
    status: "candidate",
    signals: ["call"],
    confirmedAt: null,
    meetingId: null,
    bufferStart: null,
    bufferEnd: null,
  });
  const periods = activityCalendar(store.ambientTimeline("2026-12-23").blocks);
  assert.deepEqual(
    periods.map((a) => a.kind),
    ["active", "excluded", "active", "candidate", "active"],
  );
});

test("resume and audio at the same instant keep accompanying frames in the same period", (t) => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const { id } = store.createAmbientSession(ambientDefaults);
  store.putAmbientEvent({
    id: randomUUID(),
    sessionId: id,
    kind: "resume",
    at: at(600),
  });
  store.putAmbientClip(
    clip(id, 0, { app: "Teams", idleSeconds: 0, call: true }),
  );
  store.putAmbientFrame({
    id: randomUUID(),
    sessionId: id,
    displayId: "1",
    displayName: "1",
    file: "test.jpg",
    capturedAt: at(600),
    width: 10,
    height: 10,
    excluded: false,
  });
  const periods = activityCalendar(store.ambientTimeline("2026-12-23").blocks);
  assert.deepEqual(
    periods.map((a) => a.kind),
    ["call"],
  );
  assert.equal(periods[0].evidence.length, 2);
});

test("a clip spanning local midnight contributes only its own seconds to each date", (t) => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const { id } = store.createAmbientSession(ambientDefaults);
  store.putAmbientClip({
    ...clip(id, 0, { app: "Code", idleSeconds: 0, call: false }),
    startedAt: at(-1),
    endedAt: at(1),
  });
  for (const date of ["2026-12-22", "2026-12-23"]) {
    const day = store.ambientTimeline(date);
    assert.equal(day.overview.capturedSeconds, 60);
    assert.equal(day.overview.workSeconds, 60);
  }
  assert.equal(store.ambientClips()[0].startedAt, at(-1));
});

test("legacy changes on one screen cannot be overwritten by a static display or imply active work", (t) => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const { id } = store.createAmbientSession(ambientDefaults);
  const pixels = new Uint8Array(400);
  for (let i = 0; i < 20; i++) store.putAmbientClip(clip(id, i));
  for (const i of [0, 10])
    for (const display of ["A", "B"])
      store.putAmbientFrame({
        id: randomUUID(),
        sessionId: id,
        displayId: display,
        displayName: display,
        file: "test.jpg",
        capturedAt: at(600 + i),
        width: 10,
        height: 10,
        excluded: false,
        changed: screenChanged(
          pixels,
          i === 10 && display === "A" ? new Uint8Array(400).fill(180) : pixels,
        ),
      });
  const timeline = store.ambientTimeline("2026-12-23");
  assert.deepEqual(
    activityCalendar(timeline.blocks).map((a) => a.kind),
    ["still", "changed"],
  );
  assert.equal(timeline.overview.workSeconds, 0);
});

test("pause spans follow reason changes and local midnight without spanning a closed session", (t) => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const session = store.createAmbientSession(ambientDefaults);
  store.db.prepare("UPDATE ambient_sessions SET data=? WHERE id=?").run(
    JSON.stringify({
      ...session,
      startedAt: at(-100),
      endedAt: at(50),
      status: "complete",
    }),
    session.id,
  );
  for (const [minute, kind] of [
    [-20, "idle"],
    [10, "locked"],
    [15, "resume"],
    [30, "excluded"],
  ] as const)
    store.putAmbientEvent({
      id: randomUUID(),
      sessionId: session.id,
      at: at(minute),
      kind,
    });
  const day = store.ambientTimeline("2026-12-23");
  const periods = activityCalendar(day.blocks);
  assert.deepEqual(
    periods.map((a) => [a.kind, (a.end - a.start) / 60000]),
    [
      ["idle", 10],
      ["locked", 5],
      ["excluded", 20],
    ],
  );
  assert.equal(day.overview.pausedSeconds, 35 * 60);
  assert.equal(day.overview.excludedSeconds, 20 * 60);
  assert.equal(
    store.ambientTimeline("2026-12-22").overview.pausedSeconds,
    20 * 60,
  );
});
