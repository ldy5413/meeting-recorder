import assert from "node:assert/strict";
import test from "node:test";
import { MeetingCallTracker } from "../electron/call-activity";
import { parseActiveWindow } from "../electron/windows-active-window";
import { watchWindowsCallAudio } from "../electron/windows-call-audio";

function monitor(onStarted?: () => void) {
  const events: string[] = [];
  const tracker = new MeetingCallTracker(
    () => events.push("ended"),
    () => events.push("cancel"),
    onStarted,
  );
  let now = 0;
  return {
    events,
    send(line: string, times = 1, step = 5_000) {
      for (let i = 0; i < times; i++) {
        now += step;
        tracker.sample(line, now);
      }
    },
    disconnect: () => tracker.reset(),
  };
}

test("one hint per sustained two-way call followed by a stable release", () => {
  for (const client of [1, 2, 4]) {
    const m = monitor();
    const call = `7 ${client} ${client}`;
    m.send(call, 7);
    m.send(`7 0 ${client}`, 20); // muting one direction is insufficient
    m.send("7 0 0", 3);
    assert.deepEqual(m.events, []);
    m.send(call); // a brief interruption does not count
    m.send("7 0 0", 4);
    m.send("7 0 0", 20);
    assert.deepEqual(m.events, ["ended"]);
    m.send(call, 7);
    assert.deepEqual(m.events, ["ended", "cancel"]);
    m.send("7 0 0", 4);
    assert.deepEqual(m.events, ["ended", "cancel", "ended"]);
  }
});

test("foreground evidence requires a process and a string title", () => {
  for (const value of [
    null,
    "text",
    { process: " ", title: "ignored" },
    { process: "app" },
    { process: "app", title: 42 },
  ])
    assert.equal(parseActiveWindow(value), undefined);
  assert.deepEqual(
    parseActiveWindow({ process: " app ", title: " 会议 \nignored", id: 1 }),
    { process: "app", title: "会议" },
  );
  assert.deepEqual(parseActiveWindow({ process: "app", title: "" }), {
    process: "app",
    title: "",
  });
});

test("polls do not overlap and stopping ignores in-flight results", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const samples: string[] = [];
  let respond!: (value: string) => void;
  let requests = 0;
  const stop = watchWindowsCallAudio(
    (line) => samples.push(line),
    () => samples.push("reset"),
    () => {
      requests++;
      return new Promise<string>((resolve) => (respond = resolve));
    },
  );
  t.after(stop);
  t.mock.timers.tick(8_000);
  assert.equal(requests, 1);
  respond("7 4 4");
  await Promise.resolve();
  t.mock.timers.tick(4_999);
  assert.equal(requests, 1);
  t.mock.timers.tick(1);
  assert.equal(requests, 2);
  stop();
  respond("7 0 0");
  await Promise.resolve();
  t.mock.timers.tick(10_000);
  assert.equal(requests, 2);
  assert.deepEqual(samples, ["7 4 4"]);
});

test("stopping cannot hide a device change from another watcher", async (t) => {
  const events: string[] = [];
  const stop = watchWindowsCallAudio(
    () => {},
    () => events.push("stopped"),
    async () => "-",
  );
  const stopOther = watchWindowsCallAudio(
    () => {},
    () => events.push("live"),
    async () => "7 0 0",
  );
  t.after(stopOther);
  stop();
  await Promise.resolve();
  assert.deepEqual(events, ["live"]);
});

test("unknown and transport loss reset both watchers before retry", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const events: string[] = [];
  let requests = 0;
  const stop = watchWindowsCallAudio(
    (line) => events.push(line),
    () => events.push("reset"),
    async () => {
      if (++requests === 1) return "-";
      if (requests === 2) throw new Error("timeout");
      return "1 1 1";
    },
  );
  t.after(stop);
  const stopOther = watchWindowsCallAudio(
    () => {},
    () => events.push("other reset"),
    async () => "7 0 0",
  );
  t.after(stopOther);
  await Promise.resolve();
  assert.deepEqual(events, ["reset", "other reset"]);
  t.mock.timers.tick(5_000);
  await Promise.resolve();
  stopOther();
  t.mock.timers.tick(5_000);
  await Promise.resolve();
  assert.deepEqual(events, [
    "reset",
    "other reset",
    "reset",
    "other reset",
    "1 1 1",
  ]);
  stop();
  t.mock.timers.tick(5_000);
  assert.equal(requests, 3);
});

test("sustained two-way activity reports a call start once", () => {
  for (const client of [1, 2, 4]) {
    let starts = 0;
    const m = monitor(() => starts++);
    const call = `7 ${client} ${client}`;
    m.send("7 0 0", 8);
    m.send(call, 6);
    assert.equal(starts, 0);
    m.send(call);
    assert.equal(starts, 1);
    m.send(call, 3);
    assert.equal(starts, 1);
  }
});

test("brief, one-way, cross-app and overlapping activity cannot arm a call", () => {
  const m = monitor();
  m.send("7 0 0", 20);
  m.send("7 1 1", 6);
  m.send("7 0 0", 20);
  for (const line of ["7 4 0", "7 0 1", "7 1 4", "7 6 6", "1 2 2"]) {
    m.send(line, 20);
    m.send("7 0 0", 20);
  }
  assert.deepEqual(m.events, []);
});

test("missing apps, unavailable telemetry, ambiguity and sleep reset a candidate", () => {
  for (const line of ["6 0 0", "-", "", "7 2 2", "7 1 2", "0 0 0", "noise"]) {
    const m = monitor();
    m.send("7 1 1", 7);
    m.send("7 0 0", 3);
    m.send(line);
    m.send("7 0 0", 10);
    assert.deepEqual(m.events, []);
  }
  const m = monitor();
  m.send("1 1 1", 7);
  m.send("1 0 0");
  m.send("1 0 0", 1, 600_000);
  m.send("1 0 0", 10);
  assert.deepEqual(m.events, []);
});

test("a pending countdown is revoked on new audio or lost evidence", () => {
  for (const event of ["7 4 0", "7 0 2", "1 0 0", "-", "exit"]) {
    const m = monitor();
    m.send("7 4 4", 7);
    m.send("7 0 0", 4);
    if (event === "exit") m.disconnect();
    else m.send(event);
    m.disconnect();
    assert.deepEqual(m.events, ["ended", "cancel"]);
  }
});
