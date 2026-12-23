import { spawn } from "node:child_process";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { windowsCallAudio } from "./windows-call-audio";

const pollMs = 5_000;
const timeoutMs = 10_000;

/** A two-way audio session ending is a hint, never an instruction to stop. */
export class MeetingCallTracker {
  private app = 0;
  private lastSample?: number;
  private activeSince?: number;
  private quietSince?: number;
  private armed = false;
  private reported = false;
  private startedReported = false;

  constructor(
    private onEnded: () => void,
    private onCancel: () => void,
    private onStarted: () => void = () => {},
    private onLost: () => void = () => {},
  ) {}

  reset() {
    const cancel = this.reported;
    if (this.startedReported) this.onLost();
    this.reported = this.armed = this.startedReported = false;
    this.app = 0;
    this.lastSample = this.activeSince = this.quietSince = undefined;
    if (cancel) this.onCancel();
  }

  sample(line: string, now: number) {
    // App bits for running processes, active inputs and active outputs.
    const match = /^([1-7]) ([0-7]) ([0-7])$/.exec(line);
    if (
      !match ||
      (this.lastSample !== undefined &&
        (now < this.lastSample || now - this.lastSample > timeoutMs))
    )
      return this.reset();
    const running = Number(match[1]),
      input = Number(match[2]),
      output = Number(match[3]),
      active = input | output;
    // Do not infer a departure from a disappearing app or ambiguous sessions.
    if (
      active & ~running ||
      (this.app && !(running & this.app)) ||
      active & (active - 1) ||
      (this.app && active && this.app !== active)
    )
      return this.reset();
    if (active && this.reported) this.reset();
    this.lastSample = now;
    if (active) {
      this.quietSince = undefined;
      if (input && output) {
        this.app = active;
        this.activeSince ??= now;
        if (now - this.activeSince >= 30_000) {
          this.armed = true;
          if (!this.startedReported) {
            this.startedReported = true;
            this.onStarted();
          }
        }
      } else if (!this.armed) this.reset();
      return;
    }
    if (!this.armed) return this.reset();
    this.quietSince ??= now;
    if (!this.reported && now - this.quietSince >= 15_000) {
      this.reported = true;
      this.onEnded();
    }
  }
}

/** One local probe per enabled recording. Closing the parent pipe also exits it. */
export function watchMeetingCalls(
  onCallEnded: () => void,
  onCallResumed: () => void = () => {},
  onCallStarted: () => void = () => {},
  onCallLost: () => void = () => {},
): () => void {
  if (process.platform !== "win32" || !process.env.SystemRoot) return () => {};
  const shell = join(
    process.env.SystemRoot,
    "System32/WindowsPowerShell/v1.0/powershell.exe",
  );
  const tracker = new MeetingCallTracker(
    onCallEnded,
    onCallResumed,
    onCallStarted,
    onCallLost,
  );
  let child;
  try {
    child = spawn(
      shell,
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-Mta",
        "-Command",
        windowsCallAudio,
      ],
      { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] },
    );
  } catch {
    return () => {};
  }
  const lines = createInterface({ input: child.stdout });
  let closed = false;
  let timer: NodeJS.Timeout;
  const close = () => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    lines.close();
    child.stdin.end();
    if (child.pid && child.exitCode === null) child.kill();
  };
  const lost = () => {
    if (closed) return;
    close();
    tracker.reset();
  };
  const poll = () => {
    timer = setTimeout(lost, timeoutMs);
    child.stdin.write("sample\n");
  };
  child.on("error", lost);
  child.once("exit", lost);
  child.stdin.on("error", lost);
  lines.on("error", lost);
  lines.on("line", (line) => {
    if (closed) return;
    clearTimeout(timer);
    tracker.sample(line, Date.now());
    if (!closed) timer = setTimeout(poll, pollMs);
  });
  poll();
  return close;
}
