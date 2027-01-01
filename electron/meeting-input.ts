import { randomUUID } from "node:crypto";
import type { Recording } from "./audio";
import { captureNow, type openPcm } from "./native-worker";

const rate = 48000;
type Writer = Pick<Recording, "append">;
interface Session {
  token: string;
  worker: ReturnType<typeof openPcm>;
  ready: boolean;
  writer?: Writer;
  intervals: { start: number; end: number }[];
  stopping?: Promise<void>;
  levels: number[];
  speech?: boolean;
  lastBlock: number;
  buffers: Buffer[];
  bytes: number;
  seq: number;
}

function peak(samples: Buffer) {
  let max = 0;
  for (let i = 0; i < samples.length; i += 2)
    max = Math.max(max, Math.abs(samples.readInt16LE(i)));
  return max / 32768;
}

function flush(s: Session) {
  if (!s.bytes || !s.writer) return;
  const [mic, system, mixed] = s.buffers.map((b) => b.subarray(0, s.bytes));
  s.bytes = 0;
  try {
    s.writer.append(s.seq++, mic, system, mixed);
  } catch (error) {
    const e = error as NodeJS.ErrnoException;
    if (e.code === "ENOSPC") throw new Error("磁盘空间不足，录音未完整保存");
    if (e.code) throw new Error("录音写入失败，音频可能不完整");
    throw error;
  }
}

/** Only levels and speech flags cross IPC. The WAV writer stays in main. */
export class MeetingInput {
  private session?: Session;
  private failure?: { token: string; error: Error };
  constructor(
    private open: typeof openPcm,
    private interrupted: () => void,
    private now = captureNow,
  ) {}

  get busy() {
    return !!this.session;
  }

  async prepare() {
    if (this.session) throw new Error("已有录制进行中，请先结束全天记录");
    this.failure = undefined;
    const worker = this.open("meeting", (mic, system, speech, mixed, at) => {
      if (this.session !== s) return;
      s.levels = [peak(mic), peak(system)];
      s.lastBlock = at;
      // Ordered PCM can arrive after several pause/resume transitions. Round
      // inward so no saved sample straddles a preview or paused interval.
      while (s.intervals.length) {
        const { start, end } = s.intervals[0];
        const from = Math.max(0, Math.ceil((start - at) * (rate / 1000)));
        const until = Math.floor((end - at) * (rate / 1000));
        const limit = Math.min(mic.length, until * 2);
        if (end === Infinity && !from) s.speech ||= speech;
        for (let offset = from * 2; offset < limit;) {
          const length = Math.min(rate * 2 - s.bytes, limit - offset);
          [mic, system, mixed].forEach((track, i) =>
            track.copy(s.buffers[i], s.bytes, offset, offset + length),
          );
          s.bytes += length;
          offset += length;
          if (s.bytes === rate * 2) flush(s);
        }
        if (until * 2 > mic.length) break;
        s.intervals.shift();
        flush(s);
      }
    });
    const s: Session = {
      worker,
      token: randomUUID(),
      ready: false,
      intervals: [],
      levels: [0, 0],
      lastBlock: 0,
      buffers: Array.from({ length: 3 }, () => Buffer.alloc(rate * 2)),
      bytes: 0,
      seq: 0,
    };
    this.session = s;
    void worker.done.catch((error) => {
      if (this.session !== s) return;
      this.session = undefined;
      try {
        flush(s);
      } catch (writeError) {
        error = writeError;
      }
      this.interrupt(s, error);
    });
    try {
      await worker.ready;
      if (this.session !== s) throw new Error("已取消设备检查");
      s.ready = true;
      return s.token;
    } catch (error) {
      if (this.session === s) this.abort();
      throw error;
    }
  }

  private interrupt(s: Session, error: Error) {
    this.failure = { token: s.token, error };
    if (!s.writer) return;
    try {
      this.interrupted();
    } catch (cause) {
      // A full disk can also prevent SQLite from marking the interruption.
      // Store.recover handles the stale status on startup. Keep the WAV error.
      this.failure.error = new Error(error.message, { cause });
    }
  }

  checkFailure(token?: string) {
    if (this.failure && this.failure.token === token) throw this.failure.error;
  }

  private require(token: string) {
    this.checkFailure(token);
    const s = this.session;
    if (!s?.ready || s.token !== token || s.stopping)
      throw new Error("设备检查已结束，请重新检查");
    return s;
  }

  validateStart(token: string | undefined, sampleRate: number) {
    if (!token && !this.session) return;
    if (!token || this.require(token).writer || sampleRate !== rate)
      throw new Error("设备检查已结束，请重新检查");
  }

  start(writer: Writer) {
    const s = this.session!; // validateStart and writer creation are synchronous.
    s.writer = writer;
    s.intervals.push({ start: this.now(), end: Infinity });
  }

  read(token: string) {
    const s = this.require(token);
    const stale = Math.abs(this.now() - s.lastBlock) > 1000;
    const speech = stale ? null : s.speech;
    s.speech = undefined;
    return { levels: stale ? [0, 0] : s.levels, speech };
  }

  setPaused(token: string, paused: boolean) {
    const s = this.require(token);
    if (!s.writer) throw new Error("录音已停止");
    const last = s.intervals.at(-1);
    try {
      if (!paused) {
        if (last?.end === Infinity) return;
        // Bound pending transitions even if the worker stalls.
        if (s.intervals.length >= 64)
          throw new Error("录音线程无响应，已落盘音频可在重启后恢复");
        s.intervals.push({ start: this.now(), end: Infinity });
        return;
      }
      if (last?.end !== Infinity) return;
      last.end = this.now();
      s.speech = undefined;
      flush(s);
    } catch (error) {
      this.abort();
      this.interrupt(s, error as Error);
      throw error;
    }
  }

  stop() {
    const s = this.session;
    if (!s?.writer) return Promise.resolve();
    if (s.stopping) return s.stopping;
    const last = s.intervals.at(-1);
    if (last?.end === Infinity) last.end = this.now();
    return (s.stopping = s.worker.stop().then(() => {
      if (this.session !== s) throw new Error("录音已停止");
      this.session = undefined;
      try {
        flush(s);
      } catch (error) {
        this.interrupt(s, error as Error);
        throw error;
      }
    }));
  }

  abort() {
    const s = this.session;
    if (!s) return;
    this.session = undefined;
    s.worker.abort();
    try {
      flush(s);
    } catch {
      // Already interrupted: preserve earlier writes even on a full disk.
    }
  }
}
