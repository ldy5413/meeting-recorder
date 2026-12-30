import { test } from "node:test";
import assert from "node:assert/strict";
import { AmbientCandidateTracker } from "../shared/ambient-candidate";

test("candidate starts from a call, enriches with speech, and ends when call ends", () => {
  const tracker = new AmbientCandidateTracker();
  const started = tracker.callStarted("2026-12-23T09:00:00.000Z");
  started.sessionId = "session";
  tracker.speech("2026-12-23T09:00:10.000Z");
  assert.deepEqual(tracker.candidate?.signals.sort(), ["call", "speech"]);
  tracker.callEnded("2026-12-23T09:01:00.000Z");
  assert.equal(tracker.candidate?.status, "ended");
});

test("pause interrupts a candidate and resume does not silently restart it", () => {
  const tracker = new AmbientCandidateTracker();
  tracker.callStarted("2026-12-23T09:00:00.000Z");
  tracker.speech("2026-12-23T09:00:05.000Z");
  tracker.interrupted("2026-12-23T09:00:20.000Z");
  assert.equal(tracker.candidate?.status, "interrupted");
  assert.equal(tracker.candidate?.endedAt, "2026-12-23T09:00:20.000Z");
  tracker.callStarted("2026-12-23T09:01:00.000Z");
  assert.equal(tracker.candidate?.status, "candidate");
  assert.notEqual(tracker.candidate?.startedAt, "2026-12-23T09:00:00.000Z");
});

test("candidate confirmation keeps the two-minute source range", () => {
  const tracker = new AmbientCandidateTracker();
  tracker.callStarted("2026-12-23T09:00:00.000Z");
  tracker.confirm(
    "2026-12-23T09:03:00.000Z",
    "2026-12-23T09:01:00.000Z",
    "meeting",
  );
  assert.equal(tracker.candidate?.status, "confirmed");
  assert.equal(tracker.candidate?.bufferStart, "2026-12-23T09:01:00.000Z");
  tracker.promote();
  assert.equal(tracker.candidate?.status, "promoted");
});
