import { nativeRequest } from "./native-worker";

// Ambient and recording watchers share the worker's endpoint baseline. A
// device change is reported only once, so neither can retain stale evidence.
const resets = new Set<() => void>();

export function watchWindowsCallAudio(
  sample: (line: string) => void,
  reset: () => void,
  request = () => nativeRequest("calls"),
): () => void {
  let closed = false;
  let timer: NodeJS.Timeout | undefined;
  const poll = async () => {
    let line: unknown;
    try {
      line = await request();
    } catch {
      // A transport failure or timeout is unknown, not a quiet call.
      line = "-";
    }
    if (typeof line !== "string" || line === "-") {
      // Even a stopped watcher's last poll may have consumed a device change.
      for (const invalidate of resets) invalidate();
    } else if (!closed) sample(line);
    if (!closed) timer = setTimeout(poll, 5_000);
  };
  resets.add(reset);
  void poll();
  return () => {
    closed = true;
    clearTimeout(timer);
    resets.delete(reset);
  };
}
