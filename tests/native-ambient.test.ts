import assert from "node:assert/strict";
import test from "node:test";
import { NativeAmbient } from "../electron/native-ambient";
import type { AmbientService } from "../electron/ambient";
import { captureNow, type openPcm } from "../electron/native-worker";

async function pendingCapture(disconnectOnStop = false) {
  const events: string[] = [];
  let receive!: Parameters<typeof openPcm>[1];
  let id: string | null = "test";
  const service = {
    state: () => ({ sessionId: id, status: "starting" }),
    audioStarted() {},
    appendAudio(_id: string, seq: number) {
      events.push(`clip:${seq}`);
    },
    audioStopped() {
      id = null;
      events.push("stopped");
    },
    audioError(_id: string, message: string) {
      id = null;
      events.push(message);
    },
  } as unknown as AmbientService;
  const encodes: Array<() => void> = [];
  let disconnect!: (error: Error) => void;
  const done = new Promise<void>((_, reject) => (disconnect = reject));
  const capture = new NativeAmbient(
    service,
    () => {},
    (_mode, block) => {
      receive = block;
      return {
        ready: Promise.resolve(),
        done,
        abort: () => {},
        stop: () => {
          if (!disconnectOnStop) return Promise.resolve();
          disconnect(new Error("disconnected"));
          return done;
        },
      };
    },
    () =>
      new Promise<Buffer>((resolve) =>
        encodes.push(() => resolve(Buffer.from([1]))),
      ),
  );
  capture.command("start");
  await capture.settled();
  const send = (ms: number, offset: number) =>
    receive(
      Buffer.alloc(0),
      Buffer.alloc(0),
      false,
      Buffer.alloc(ms * 96),
      captureNow() - offset,
    );
  return { capture, events, encodes, send, disconnect };
}

test("handoff and quit wait for an interrupted stream's pending tail", async () => {
  for (const action of ["pause", "stop"] as const) {
    const { capture, events, encodes, send, disconnect } =
      await pendingCapture();
    send(500, 1000);
    disconnect(new Error("disconnected"));
    await new Promise<void>((resolve) => setImmediate(resolve));
    capture.command(action);
    let settled = false;
    const done = capture.settled().then(() => (settled = true));
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(settled, false);
    encodes[0]();
    await done;
    assert.deepEqual(events, ["clip:0", "disconnected"]);
  }
});

test("two serial encodes can finish after the old five-second deadline", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { capture, events, encodes, send } = await pendingCapture();
  send(30000, 31000);
  send(500, 1000);
  capture.command("stop");
  await new Promise<void>((resolve) => setImmediate(resolve));
  t.mock.timers.tick(3500);
  encodes[0]();
  await new Promise<void>((resolve) => setImmediate(resolve));
  t.mock.timers.tick(3500);
  assert.deepEqual(events, ["clip:0"]);
  encodes[1]();
  await capture.settled();
  assert.deepEqual(events, ["clip:0", "clip:1", "stopped"]);
});

test("a stuck native tail reports loss and cannot save after timeout", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { capture, events, encodes, send } = await pendingCapture();
  send(500, 1000);
  capture.command("stop");
  await new Promise<void>((resolve) => setImmediate(resolve));
  t.mock.timers.tick(15001);
  await capture.settled();
  encodes[0]();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(events, ["全天采集收尾超时，尾段可能未保存"]);
});

test("a device loss while stopping cannot extend the deadline for later waiters", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { capture, events, encodes, send } = await pendingCapture(true);
  send(500, 1000);
  capture.command("stop");
  const first = capture.settled();
  await new Promise<void>((resolve) => setImmediate(resolve));
  let settled = false;
  void capture.settled().then(() => (settled = true));
  t.mock.timers.tick(15001);
  await first;
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(settled, true);
  encodes[0]();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(events, ["全天采集收尾超时，尾段可能未保存"]);
});

test("a wall-clock jump during encoding discards the unmappable tail", async (t) => {
  const { capture, events, encodes, send } = await pendingCapture();
  send(500, 1000);
  capture.command("stop");
  await new Promise<void>((resolve) => setImmediate(resolve));
  const later = Date.now() + 120000;
  t.mock.method(Date, "now", () => later);
  encodes[0]();
  await capture.settled();
  assert.deepEqual(events, ["系统时间已变更，已中断全天采集"]);
});

for (const resume of [false, true]) {
  test(`cancel opening WASAPI before ${resume ? "rapid pause/resume" : "stop"}`, async () => {
    let opens = 0,
      starts = 0,
      aborts = 0,
      stops = 0,
      failures = 0;
    const service = {
      state: () => ({ sessionId: "test", status: "starting" }),
      audioStarted: () => starts++,
      audioStopped: () => stops++,
      audioError: () => failures++,
    } as unknown as AmbientService;
    const capture = new NativeAmbient(
      service,
      () => {},
      () => {
        const first = ++opens === 1;
        let cancel!: (e: Error) => void;
        const pending = new Promise<void>((_, reject) => (cancel = reject));
        return {
          ready: first ? pending : Promise.resolve(),
          done: pending,
          stop: async () => {},
          abort: () => {
            aborts++;
            cancel(new Error("cancelled"));
          },
        };
      },
    );
    capture.command("start");
    await Promise.resolve();
    assert.equal(opens, 1);
    capture.command(resume ? "pause" : "stop");
    assert.equal(aborts, 1);
    if (resume) capture.command("resume");
    await capture.settled();
    assert.equal(opens, resume ? 2 : 1);
    assert.equal(starts, resume ? 1 : 0);
    assert.equal(stops, resume ? 0 : 1);
    assert.equal(failures, 0);
    capture.abort();
  });
}
