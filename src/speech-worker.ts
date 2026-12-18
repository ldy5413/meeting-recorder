import { createSpeechDetector } from "./voice-activity";

// Only classification results leave this local worker. Terminating the worker
// releases both the detector and its per-recording adaptation state.
interface Inputs {
  port: MessagePort;
  inputCount: number;
}
let worklet: MessagePort;
self.onmessage = async ({ data }: MessageEvent<Inputs | boolean>) => {
  if (typeof data === "boolean") return worklet.postMessage(data);
  worklet = data.port;
  try {
    const classify = await createSpeechDetector(data.inputCount);
    worklet.onmessage = ({ data: { at, frames } }) => {
      self.postMessage({ at, speech: classify(frames) });
    };
  } catch {
    self.postMessage(null);
  }
};
