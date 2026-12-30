import { test } from "node:test";
import assert from "node:assert/strict";
import { createSpeechDetector } from "../src/voice-activity";
import { monitorSpeech } from "../src/speech-monitor";
import { Recorder } from "../src/recorder";
import type { Bridge } from "../shared/types";

const silence = new Float32Array(9600);
// Synthetic 200 ms voiced segment with a pitch glide and vowel-like harmonics.
const voiced = Float32Array.from(silence, (_, i) => {
  const t = i / 48000;
  const phase = 2 * Math.PI * (150 * t + 80 * t * t);
  return (
    0.16 *
    Math.sin(Math.PI * t * 5) *
    (Math.sin(phase) +
      0.25 * Math.sin(4 * phase) +
      0.25 * Math.sin(8 * phase) +
      0.2 * Math.sin(13 * phase))
  );
});

test("offline voice detection considers both tracks and returns to quiet after hangover", async () => {
  const detect = await createSpeechDetector(2);
  assert.equal(detect([silence, silence]), false);
  assert.equal(detect([voiced, silence]), true);
  detect([silence, silence]);
  assert.equal(detect([silence, silence]), false);
  assert.equal(detect([silence, voiced]), true);
  const solo = await createSpeechDetector(1);
  assert.equal(solo([silence]), false);
  assert.equal(solo([voiced]), true);
});

test("absent, partial and invalid input never count as silence", async () => {
  const detect = await createSpeechDetector(2);
  assert.equal(detect([silence]), null);
  assert.equal(detect([silence, new Float32Array(480)]), null);
  const invalid = silence.slice();
  invalid[0] = NaN;
  assert.equal(detect([invalid, silence]), null);
  assert.equal(
    await monitorSpeech({ sampleRate: 48000 } as AudioContext, [], () =>
      assert.fail(),
    ),
    undefined,
  );
});

test("worklet flush failure reports an interrupted recording even if the writer closes", async () => {
  const requests: unknown[] = [];
  const recorder = new Recorder(
    {
      invoke: async (req) => {
        requests.push(req);
      },
    } as Bridge,
    () => {},
    () => assert.fail(),
  );
  recorder.id = "synthetic";
  recorder.node = { disconnect() {} } as AudioWorkletNode;
  recorder.active = async () => {
    throw new Error("timeout");
  };
  await assert.rejects(recorder.stop(), /timeout/);
  assert.deepEqual(requests, [
    { op: "record.stop", id: "synthetic", interrupted: true },
  ]);
});

test("competing stop requests share the pending final audio write and one save", async () => {
  const operations: string[] = [];
  const recorder = new Recorder(
    {
      invoke: async (req: { op: string }) => {
        operations.push(req.op);
      },
    } as Bridge,
    () => {},
    () => assert.fail(),
  );
  recorder.id = "synthetic";
  let finishWrite!: () => void;
  recorder.pending = new Promise<void>((resolve) => {
    finishWrite = resolve;
  });
  const first = recorder.stop();
  assert.equal(recorder.stop(), first);
  assert.equal(recorder.stopping, true);
  assert.equal(recorder.closed, false);
  assert.deepEqual(operations, []);
  finishWrite();
  await first;
  assert.equal(recorder.closed, true);
  assert.deepEqual(operations, ["record.stop"]);
});
