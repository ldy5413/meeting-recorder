import assert from "node:assert/strict";
import test from "node:test";
import { guardDefaults, type GuardSettings } from "../shared/recording-guard";
import { SettingsSchema } from "../shared/types";
import { RecordingGuard } from "../src/recording-guard";

const twoHours = 7_200_000;

function setup(settings: Partial<GuardSettings> = {}, hasAudio = true) {
  let now = 0;
  const guard = new RecordingGuard(
    { ...guardDefaults, ...settings },
    () => now,
    hasAudio,
  );
  const advance = (ms: number) => {
    now += ms;
  };
  const quiet = (seconds: number) => {
    guard.sample(false);
    for (let i = 0; i < seconds; i++) {
      advance(1000);
      guard.sample(false);
      guard.view();
    }
  };
  return { guard, quiet, advance };
}

test("old settings remain valid and custom reminder limits round-trip", () => {
  const old = {
    asrUrl: "http://localhost:8765",
    baseUrl: "https://example.org/v1",
    model: "",
    contextBudget: 32768,
    consent: false,
  };
  assert.deepEqual(SettingsSchema.parse(old), old);
  assert.equal(guardDefaults.callDetection, false);
  const recordingGuard = {
    ...guardDefaults,
    quietMinutes: 60,
    countdownSeconds: 15,
    mini: false,
    callDetection: true,
  };
  const saved = { ...old, recordingGuard };
  assert.deepEqual(SettingsSchema.parse(saved), saved);
  for (const bad of [
    { quietMinutes: 0 },
    { quietMinutes: 61 },
    { quietMinutes: 1.5 },
    { countdownSeconds: 14 },
    { countdownSeconds: 301 },
    { autoStop: "false" },
  ])
    assert.equal(
      SettingsSchema.safeParse({
        ...old,
        recordingGuard: { ...recordingGuard, ...bad },
      }).success,
      false,
    );
});

test("only continuous quiet can trigger a prompt and only a matching display starts its clock", () => {
  const { guard, quiet, advance } = setup();
  advance(300_000); // no samples
  assert.equal(guard.view().reminder, undefined);
  quiet(299);
  guard.sample(true);
  quiet(299);
  assert.equal(guard.view().reminder, undefined);
  quiet(1);
  assert.equal(guard.view().reminder, "silence");
  guard.control({ action: "shown", reason: "call" });
  quiet(120);
  assert.equal(guard.view().remaining, undefined);
  guard.control({ action: "shown", reason: "silence" });
  assert.equal(guard.view().remaining, 60);
  quiet(59);
  guard.control({ action: "shown", reason: "silence" });
  advance(999);
  assert.equal(guard.view().remaining, 1);
  advance(1);
  assert.equal(guard.view().remaining, 0);
});

test("missing samples invalidate silence even if a new sample arrives before the next timer tick", () => {
  for (const loss of ["unknown", "stale", "gap"]) {
    const { guard, quiet, advance } = setup({ quietMinutes: 1 });
    quiet(60);
    assert.equal(guard.view().reminder, "silence");
    guard.control({ action: "shown", reason: "silence" });
    quiet(59);
    if (loss === "unknown") guard.sample(null);
    else {
      advance(3_000);
      if (loss === "gap") guard.sample(false);
    }
    assert.equal(guard.view().remaining, undefined);
    assert.equal(guard.view().reminder, undefined);
    quiet(59);
    assert.equal(guard.view().reminder, undefined);
  }
});

test("speech, continuing and pausing each grant a full new quiet interval", () => {
  for (const event of ["speech", "continue", "pause"]) {
    const { guard, quiet } = setup({ quietMinutes: 1, countdownSeconds: 15 });
    quiet(60);
    assert.equal(guard.view().reminder, "silence");
    guard.control({ action: "shown", reason: "silence" });
    assert.equal(guard.view().remaining, 15);
    if (event === "speech") guard.sample(true);
    else if (event === "continue") guard.control({ action: "continue" });
    else {
      guard.setPaused(true);
      quiet(120);
      guard.setPaused(false);
      assert.equal(guard.view().elapsed, 60);
    }
    guard.control({ action: "shown", reason: "silence" });
    quiet(59);
    assert.equal(guard.view().reminder, undefined);
    quiet(1);
    assert.equal(guard.view().reminder, "silence");
    assert.equal(guard.view().remaining, undefined);
  }
});

test("reminder-only mode and a failed overlay cannot auto-save", () => {
  for (const autoStop of [true, false]) {
    const { guard, quiet } = setup({ autoStop, callDetection: true });
    quiet(300);
    assert.equal(guard.view().reminder, "silence");
    guard.control({ action: "shown", reason: "silence" });
    if (autoStop) guard.control({ action: "unavailable" });
    quiet(90);
    assert.equal(guard.view().remaining, undefined);
    guard.control({ action: "call-ended" });
    guard.control({ action: "shown", reason: "call" });
    quiet(60);
    assert.equal(guard.view().remaining, undefined);
  }
});

test("call reminders have their own 30 second countdown and cancel on resumed activity", () => {
  const { guard, quiet } = setup({ callDetection: true, silence: false });
  for (const event of ["resumed", "speech", "loss", "expire"]) {
    quiet(1);
    guard.control({ action: "call-ended" });
    assert.equal(guard.view().reminder, "call");
    assert.equal(guard.view().remaining, undefined);
    guard.control({ action: "shown", reason: "call" });
    assert.equal(guard.view().remaining, 30);
    quiet(29);
    if (event === "expire") {
      quiet(1);
      assert.equal(guard.view().remaining, 0);
      break;
    }
    if (event === "resumed") guard.control({ action: "call-resumed" });
    else guard.sample(event === "speech" ? true : null);
    if (event === "loss") {
      assert.equal(guard.view().reminder, "call");
      assert.equal(guard.view().remaining, undefined);
      guard.control({ action: "continue" });
    }
    assert.equal(guard.view().reminder, undefined);
    assert.equal(guard.view().remaining, undefined);
  }
});

test("a call prompt replacing a silence prompt cannot inherit its deadline or display acknowledgement", () => {
  const { guard, quiet } = setup({ callDetection: true, quietMinutes: 1 });
  quiet(60);
  guard.control({ action: "shown", reason: "silence" });
  quiet(59);
  assert.equal(guard.view().remaining, 1);
  guard.control({ action: "call-ended" });
  guard.control({ action: "shown", reason: "silence" });
  quiet(1);
  assert.equal(guard.view().reminder, "call");
  assert.equal(guard.view().remaining, undefined);
  guard.control({ action: "shown", reason: "call" });
  assert.equal(guard.view().remaining, 30);
});

test("deliberately silent video can use call detection, missing audio cannot cause a stop", () => {
  for (const hasAudio of [true, false]) {
    const { guard, advance } = setup({ callDetection: true }, hasAudio);
    guard.control({ action: "call-ended" });
    assert.equal(guard.view().reminder, "call");
    guard.control({ action: "shown", reason: "call" });
    for (let second = 0; second < 30; second++) {
      advance(1000);
      guard.view();
    }
    assert.equal(guard.view().remaining, hasAudio ? undefined : 0);
  }
  const { guard, quiet, advance } = setup({ callDetection: true });
  quiet(1);
  guard.control({ action: "call-ended" });
  guard.control({ action: "shown", reason: "call" });
  advance(30_000);
  assert.equal(guard.view().remaining, undefined);
});

test("paused time never triggers reminders and every two active hours is reminder-only", () => {
  const { guard, advance } = setup({ callDetection: true });
  advance(twoHours);
  guard.setPaused(true);
  guard.control({ action: "call-ended" });
  advance(twoHours);
  assert.equal(guard.view().paused, true);
  assert.equal(guard.view().reminder, undefined);
  guard.setPaused(false);
  assert.equal(guard.view().elapsed, 7200);
  assert.equal(guard.view().reminder, "long");
  guard.control({ action: "shown", reason: "long" });
  guard.sample(true);
  advance(120_000);
  assert.equal(guard.view().remaining, undefined);
  assert.equal(guard.view().reminder, "long");
  guard.control({ action: "continue" });
  advance(twoHours - 120_001);
  assert.equal(guard.view().reminder, undefined);
  advance(1);
  assert.equal(guard.view().reminder, "long");
});

test("unavailable speech detection is visible and recovers after receiving a fresh sample", () => {
  const { guard, advance } = setup();
  advance(5000);
  assert.ok(guard.view().speechUnavailable);
  guard.sample(false);
  assert.equal(guard.view().speechUnavailable, false);
  advance(5000);
  assert.ok(guard.view().speechUnavailable);
  guard.setPaused(true);
  assert.equal(guard.view().speechUnavailable, false);
  guard.setPaused(false);
  assert.equal(guard.view().speechUnavailable, false);
  const video = setup({}, false);
  video.advance(90000);
  assert.equal(video.guard.view().speechUnavailable, false);
});

test("disabled sources cannot initiate reminders", () => {
  const { guard, quiet } = setup({ silence: false, longReminder: false });
  guard.control({ action: "call-ended" });
  quiet(7200);
  assert.equal(guard.view().reminder, undefined);
});
