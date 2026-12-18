export type SpeechListener = (speech: boolean | null) => void;

export interface SpeechMonitor {
  setActive(active: boolean): void;
  dispose(): void;
}

/** Missing or stale audio is unknown, never evidence of silence. */
export async function monitorSpeech(
  context: AudioContext,
  sources: MediaStreamAudioSourceNode[],
  report?: SpeechListener,
): Promise<SpeechMonitor | undefined> {
  if (!report || !sources.length || context.sampleRate !== 48000) return;
  const tracks = sources.flatMap((s) => s.mediaStream.getAudioTracks());
  if (tracks.length !== sources.length) return;
  let worker: Worker | undefined;
  let node: AudioWorkletNode | undefined;
  let active = false;
  const connected: AudioNode[] = [];
  const dispose = () => {
    active = false;
    worker?.terminate();
    worker = undefined;
    if (node) for (const source of connected.splice(0)) source.disconnect(node);
    for (const track of tracks) track.removeEventListener("mute", unavailable);
    context.removeEventListener("statechange", unavailable);
  };
  const unavailable = () => {
    if (active) report(null);
  };
  const failed = () => {
    unavailable();
    dispose();
  };
  try {
    await context.audioWorklet.addModule(
      new URL("./speech-worklet.js", document.baseURI).href,
    );
    if (context.state === "closed") return;
    node = new AudioWorkletNode(context, "speech-frames", {
      numberOfInputs: sources.length,
      numberOfOutputs: 0,
      channelCount: 1,
      channelCountMode: "explicit",
    });
    for (const source of sources) {
      source.connect(node, 0, connected.length);
      connected.push(source);
    }
    worker = new Worker(new URL("./speech-worker.ts", import.meta.url), {
      type: "module",
    });
    node.onprocessorerror = worker.onerror = failed;
    worker.onmessageerror = failed;
    // Transfer the worklet port so PCM never queues on a busy renderer.
    worker.postMessage({ port: node.port, inputCount: sources.length }, [
      node.port,
    ]);
    let since = 0;
    worker.onmessage = ({ data }) => {
      if (!data) return failed();
      if (!active || data.at < since) return;
      if (
        context.state !== "running" ||
        context.currentTime - data.at > 1 ||
        tracks.some((t) => !t.enabled || t.muted || t.readyState !== "live")
      )
        return unavailable();
      report(data.speech);
    };
    for (const track of tracks) track.addEventListener("mute", unavailable);
    context.addEventListener("statechange", unavailable);
    return {
      setActive(value) {
        active = value;
        since = context.currentTime;
        worker?.postMessage(value);
      },
      dispose,
    };
  } catch {
    // The optional detector must never prevent recording or saving.
    failed();
  }
}
