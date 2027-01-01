import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { openPcm } from "../electron/native-worker";
import { MeetingInput } from "../electron/meeting-input";
import { Recorder } from "../src/recorder";
import { RequestSchema, type Request } from "../shared/types";

function fixture(onInterrupted?: () => void) {
  const epoch = Date.now() - performance.now();
  let block!: Parameters<typeof openPcm>[1];
  let end!: () => void, lose!: (error: Error) => void;
  const done = new Promise<void>((resolve, reject) => {
    end = resolve;
    lose = reject;
  });
  const events: string[] = [];
  const input = new MeetingInput(
    (mode, receive) => {
      assert.equal(mode, "meeting");
      block = receive;
      return {
        ready: Promise.resolve(),
        done,
        stop() {
          events.push("stop");
          return done;
        },
        abort() {
          lose(new Error("cancelled"));
        },
      };
    },
    onInterrupted ?? (() => events.push("interrupted")),
    () => epoch + performance.now(),
  );
  const writer = {
    append(seq: number, mic: Uint8Array, system: Uint8Array, mixed?: Buffer) {
      assert.deepEqual(system, Buffer.alloc(mic.length, 32));
      assert.deepEqual(mixed, Buffer.alloc(mic.length, 96));
      assert.deepEqual(mic, Buffer.alloc(mic.length, 64));
      events.push(`${seq}:${mic.length / 2}`);
    },
  };
  const send = (samples: number, at = Date.now() + 100, speech = false) =>
    block(
      Buffer.alloc(samples * 2, 64),
      Buffer.alloc(samples * 2, 32),
      speech,
      Buffer.alloc(samples * 2, 96),
      at,
    );
  return {
    input,
    send,
    get block() {
      return block;
    },
    end,
    lose,
    writer,
    events,
  };
}

test("stop seals all tracks at the request, not when the last packet arrives", async (t) => {
  let now = 0;
  const origin = 1700000000000;
  t.mock.method(Date, "now", () => origin);
  t.mock.method(performance, "now", () => now);
  const { input, writer, send, end, events } = fixture();
  await input.prepare();
  input.start(writer);
  now = 60;
  const stop = input.stop();
  now = 250;
  send(4800, origin);
  send(4800, origin + 100);
  end();
  await stop;
  assert.deepEqual(events, ["stop", "0:2880"]);
});

test("a full disk remains visible to its own token if the interruption status also fails to save", async () => {
  let interrupted = false;
  const { input, send, lose } = fixture(() => {
    interrupted = true;
    throw new Error("SQLite write refused");
  });
  const token = await input.prepare();
  input.start({
    append() {
      throw Object.assign(new Error("write failed"), { code: "ENOSPC" });
    },
  });
  send(4800);
  lose(new Error("device disconnected"));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(interrupted, true);
  assert.equal(input.busy, false);
  assert.throws(() => input.read(token), /磁盘空间不足，录音未完整保存/);
  assert.throws(() => input.checkFailure(token), /磁盘空间不足/);
  assert.throws(() => input.read(randomUUID()), /设备检查已结束/);
});

test("delayed frames retain only active samples across preview, rapid pauses and paused stop", async (t) => {
  let now = 0;
  const origin = 1700000000000;
  t.mock.method(Date, "now", () => origin);
  t.mock.method(performance, "now", () => now);
  const f = fixture();
  const { input, end } = f;
  const token = await input.prepare();
  const writes: Buffer[][] = [];
  now = 10;
  input.start({
    append(seq, mic, system, mixed) {
      assert.equal(seq, writes.length);
      writes.push([Buffer.from(mic), Buffer.from(system), Buffer.from(mixed!)]);
    },
  });
  const tracks = [0, 10000, 20000].map((base) => {
    const data = Buffer.alloc(9600 * 2);
    for (let i = 0; i < 9600; i++) data.writeInt16LE(base + i, 2 * i);
    return data;
  });
  const deliver = (ms: number) => {
    const [mic, system, mixed] = tracks.map((track) =>
      track.subarray(ms * 96, (ms + 100) * 96),
    );
    f.block(mic, system, true, mixed, origin + ms);
  };
  now = 32.01;
  input.setPaused(token, true);
  now = 50.01;
  input.setPaused(token, false);
  now = 70;
  input.setPaused(token, true);
  now = 90;
  input.setPaused(token, false);
  now = 140;
  deliver(0);
  now = 165;
  input.setPaused(token, true);
  const stop = input.stop();
  deliver(100);
  end();
  await stop;
  for (const [i, track] of tracks.entries()) {
    const expected = Buffer.concat([
      track.subarray(10 * 96, 32 * 96),
      track.subarray(50 * 96 + 2, 70 * 96),
      track.subarray(90 * 96, 165 * 96),
    ]);
    const actual = Buffer.concat(writes.map((write) => write[i]));
    assert.equal(actual.length, expected.length);
    assert.ok(actual.equals(expected), `track ${i} has incorrect samples`);
  }
});

test("pause drains delayed whole and partial frames, including interruption mid-drain", async (t) => {
  let now = 0;
  const origin = 1700000000000;
  t.mock.method(Date, "now", () => origin);
  t.mock.method(performance, "now", () => now);
  for (const interrupted of [false, true]) {
    now = 0;
    const { input, send, lose, writer, events } = fixture();
    const token = await input.prepare();
    input.start(writer);
    now = 135;
    input.setPaused(token, true);
    send(4800, origin, true);
    assert.deepEqual(events, []);
    assert.equal(input.read(token).speech, undefined);
    if (interrupted) {
      lose(new Error("disconnected"));
      await Promise.resolve();
      assert.deepEqual(events, ["0:4800", "interrupted"]);
    } else {
      send(4800, origin + 100);
      send(4800, origin + 200);
      assert.deepEqual(events, ["0:6480"]);
      input.abort();
    }
  }
});

test("native meeting meters preview, excludes preview/paused blocks and drains before close", async () => {
  const { input, send, end, writer, events } = fixture();
  const token = await input.prepare();
  send(4800);
  assert.deepEqual(input.read(token), {
    levels: [0x4040 / 32768, 0x2020 / 32768],
    speech: undefined,
  });
  input.validateStart(token, 48000);
  input.start(writer);
  send(1, Date.now() - 5000, true);
  assert.equal(input.read(token).speech, null);
  send(4800, undefined, true);
  for (let i = 0; i < 9; i++) send(4800);
  assert.equal(input.read(token).speech, true);
  assert.equal(input.read(token).speech, undefined);
  send(7);
  assert.equal(input.read(token).speech, false);
  input.setPaused(token, true);
  assert.deepEqual(events, ["0:48000", "1:7"]);
  send(4800);
  input.setPaused(token, false);
  send(4800, Date.now() - 5000);
  send(4800);
  const stopping = input.stop();
  assert.equal(input.stop(), stopping);
  assert.throws(() => input.setPaused(token, true));
  send(17);
  end();
  await stopping;
  assert.deepEqual(events, ["0:48000", "1:7", "stop", "2:4800"]);
  assert.equal(input.busy, false);
  assert.throws(() => input.read(token));
});

test("wall-clock rollback cannot admit preview or paused audio", async (t) => {
  const { input, writer, events, send, end } = fixture();
  const token = await input.prepare();
  const before = Date.now();
  t.mock.method(Date, "now", () => before - 60000);
  input.start(writer);
  send(10, before - 100);
  input.setPaused(token, true);
  input.setPaused(token, false);
  send(10, before - 50);
  send(25, before + 500);
  const stop = input.stop();
  end();
  await stop;
  assert.deepEqual(events, ["stop", "0:25"]);
});

test("preview grant is exclusive, revocable and bound to an explicit dual-source request", async () => {
  const { input, events } = fixture();
  const request = {
    op: "record.input.prepare",
    microphone: true,
    system: true,
    screen: false,
    deviceId: "",
  };
  assert.ok(RequestSchema.safeParse(request).success);
  for (const changes of [
    { system: false },
    { microphone: false },
    { screen: true },
    { deviceId: "other" },
  ])
    assert.equal(
      RequestSchema.safeParse({ ...request, ...changes }).success,
      false,
    );
  input.validateStart(undefined, 16000);
  const token = await input.prepare();
  await assert.rejects(input.prepare());
  assert.throws(() => input.validateStart(undefined, 48000));
  assert.throws(() => input.validateStart(randomUUID(), 48000));
  assert.throws(() => input.validateStart(token, 16000));
  assert.throws(() => input.setPaused(token, true));
  input.abort();
  await Promise.resolve();
  assert.throws(() => input.validateStart(token, 48000));
  assert.deepEqual(events, []);
});

test("worker loss saves the partial second once; a paused stop cannot save late audio", async () => {
  for (const paused of [false, true]) {
    const { input, send, lose, end, writer, events } = fixture();
    const token = await input.prepare();
    input.start(writer);
    send(45);
    if (paused) {
      input.setPaused(token, true);
      const stopping = input.stop();
      send(99);
      end();
      await stopping;
      assert.deepEqual(events, ["0:45", "stop"]);
    } else {
      lose(new Error("disconnected"));
      await Promise.resolve();
      send(99);
      assert.deepEqual(events, ["0:45", "interrupted"]);
    }
    assert.equal(input.busy, false);
  }
});

test("renderer binds native recording to preview and waits for pending start before stop", async () => {
  const token = randomUUID(),
    id = randomUUID();
  const requests: Request[] = [];
  let started!: () => void;
  const recorder = new Recorder(
    {
      supportsMeetingInput: true,
      invoke: async (request) => {
        requests.push(RequestSchema.parse(request));
        if (request.op === "record.input.prepare") return token;
        if (request.op === "record.input.read") return { levels: [0.5, 0.25] };
        if (request.op === "record.start")
          await new Promise<void>((resolve) => (started = resolve));
      },
    },
    (levels) => assert.deepEqual(levels, [0.5, 0.25]),
    (message) => assert.fail(message),
  );
  await recorder.prepare("", true, true);
  const start = recorder.start(id);
  const stop = recorder.stop();
  assert.deepEqual(requests.at(-1), {
    op: "record.start",
    id,
    sampleRate: 48000,
    inputToken: token,
  });
  started();
  await Promise.all([start, stop]);
  assert.deepEqual(requests.at(-1), {
    op: "record.stop",
    inputToken: token,
    id,
    interrupted: false,
  });
  assert.equal(recorder.closed, true);
});

test("stop cannot overtake a pending native pause or resume acknowledgement", async () => {
  for (const paused of [true, false]) {
    let acknowledge!: () => void;
    const pending = new Promise<void>((resolve) => (acknowledge = resolve));
    const ops: string[] = [];
    const recorder = new Recorder(
      {
        invoke: async (r) => {
          ops.push(r.op);
          if (r.op === "record.input.pause") {
            assert.equal(r.paused, paused);
            await pending;
          }
        },
      },
      () => {},
      () => assert.fail(),
    );
    recorder.inputToken = randomUUID();
    recorder.id = randomUUID();
    const transition = paused ? recorder.pause() : recorder.resume();
    const stop = recorder.stop();
    await Promise.resolve();
    assert.deepEqual(ops, ["record.input.pause"]);
    acknowledge();
    await Promise.all([transition, stop]);
    assert.deepEqual(ops, ["record.input.pause", "record.stop"]);
  }
});

test("opening failures and preview cancellation release the helper before ready", async () => {
  for (const cancelled of [true, false]) {
    let reject!: (error: Error) => void;
    const pending = new Promise<void>((_, fail) => (reject = fail));
    const input = new MeetingInput(
      () => ({
        ready: pending,
        done: pending,
        stop: () => pending,
        abort: () => reject(new Error("cancelled")),
      }),
      () => assert.fail(),
    );
    const prepare = input.prepare();
    if (cancelled) input.abort();
    else reject(new Error("unavailable"));
    await assert.rejects(prepare, cancelled ? /cancelled/ : /unavailable/);
    assert.equal(input.busy, false);
  }
});

test("disk failures release the native session without retrying an incomplete write", async () => {
  for (const phase of ["batch", "pause", "stop"]) {
    const { input, events, send, end, lose } = fixture();
    const token = await input.prepare();
    let attempts = 0;
    input.start({
      append() {
        attempts++;
        throw new Error("full");
      },
    });
    if (phase === "batch") {
      // Like openPcm, fail the worker on a thrown block callback.
      try {
        send(48000);
      } catch (error) {
        lose(error as Error);
      }
      await Promise.resolve();
    } else {
      send(20);
      if (phase === "pause")
        assert.throws(() => input.setPaused(token, true), /full/);
      else {
        const stop = input.stop();
        end();
        await assert.rejects(stop, /full/);
      }
    }
    assert.equal(attempts, 1);
    assert.equal(input.busy, false);
    assert.deepEqual(
      events,
      phase === "stop" ? ["stop", "interrupted"] : ["interrupted"],
    );
    assert.throws(() => input.checkFailure(token), /full/);
  }
});

test("mic-only, named devices, browser and native-disabled launches stay on the web path", async (t) => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      mediaDevices: {
        getUserMedia() {
          throw new Error("web input");
        },
      },
    },
  });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "navigator", original);
    else Reflect.deleteProperty(globalThis, "navigator");
  });
  for (const [supportsMeetingInput, device, system, calls] of [
    [true, "", false, 0],
    [true, "selected", true, 0],
    [false, "", true, 0],
    [true, "", true, 1],
  ] as const) {
    const ops: string[] = [];
    const recorder = new Recorder(
      {
        supportsMeetingInput,
        invoke: async ({ op }) => {
          ops.push(op);
          return null;
        },
      },
      () => {},
      () => assert.fail(),
    );
    await assert.rejects(recorder.prepare(device, system, true), /web input/);
    assert.deepEqual(ops, calls ? ["record.input.prepare"] : []);
  }
});
