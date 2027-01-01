import type { AmbientService } from "./ambient";
import { captureNow, openPcm } from "./native-worker";
import { mediaCommand } from "./video";

// The worker never receives a storage path. Even interrupted/partial intervals
// pass the same privacy and sequence checks as completed clips before persistence.
export function encodeAmbient(pcm: Buffer) {
  return mediaCommand(
    "ffmpeg",
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "s16le",
      "-ar",
      "48000",
      "-ac",
      "1",
      "-i",
      "pipe:0",
      "-c:a",
      "libopus",
      "-b:a",
      "64000",
      "-f",
      "webm",
      "pipe:1",
    ],
    AbortSignal.timeout(4000),
    undefined,
    pcm,
  );
}

export class NativeAmbient {
  private transition = Promise.resolve();
  private pipe?: ReturnType<typeof openPcm>;
  private seq = 0;
  private chunks: Buffer[] = [];
  private bytes = 0;
  private startMs = 0;
  private speech = false;
  private wallOffset = 0;
  private cutoff = Infinity;
  private writing = Promise.resolve();
  private discarded?: string;
  private generation = 0;
  private opening?: ReturnType<typeof openPcm>;

  constructor(
    private service: AmbientService,
    private onError: () => void,
    private open = openPcm,
    private encode = encodeAmbient,
  ) {}

  settled() {
    return this.transition;
  }

  // Consent withdrawal invalidates in-flight encodes as well as the PCM tail.
  revoke() {
    this.discarded = this.service.state().sessionId ?? undefined;
    this.reset();
  }

  command(action: "start" | "pause" | "resume" | "stop") {
    const id = this.service.state().sessionId;
    if (!id) return;
    const generation = ++this.generation;
    if (action === "pause" || action === "stop") {
      this.cutoff = Math.min(this.cutoff, captureNow());
      if (this.opening) this.abort();
    }
    this.transition = this.transition
      .then(async () => {
        if (this.service.state().sessionId !== id) return;
        if (action === "pause" || action === "stop") {
          try {
            await this.pipe?.stop();
          } catch {
            // done's rejection handler has already queued the permitted tail.
            await this.writing;
            return;
          }
          if (this.service.state().sessionId !== id) return;
          this.pipe = undefined;
          this.flush(id);
          await this.writing;
          if (action === "stop" && this.service.state().sessionId === id)
            this.service.audioStopped(id);
          return;
        }
        if (action === "start") this.seq = 0;
        if (
          generation !== this.generation ||
          this.service.state().status !== "starting" ||
          this.pipe
        )
          return;
        this.cutoff = Infinity;
        this.wallOffset = Date.now() - captureNow();
        const pipe = this.open(
          "ambient",
          (_mic, _system, speech, pcm, startedAt) => {
            if (
              this.pipe !== pipe ||
              this.service.state().sessionId !== id ||
              this.discarded === id
            )
              return;
            if (Math.abs(Date.now() - captureNow() - this.wallOffset) > 1000) {
              // Never join audio across a wall-clock correction. The scheduler
              // can open a new session with a fresh calendar mapping.
              this.revoke();
              throw new Error("系统时间已变更，已中断全天采集");
            }
            const samples = Math.floor((this.cutoff - startedAt) * 48);
            if (samples <= 0) return;
            if (samples * 2 < pcm.length) pcm = pcm.subarray(0, samples * 2);
            if (!this.bytes) this.startMs = startedAt;
            this.chunks.push(pcm);
            this.bytes += pcm.length;
            if (speech && !this.speech) {
              this.speech = true;
              if (this.service.state().status === "recording")
                this.service.setVad(id, "speech");
            }
            if (this.bytes >= 48000 * 2 * 30) this.flush(id);
          },
        );
        this.pipe = this.opening = pipe;
        void pipe.done.catch((error) => {
          if (this.pipe !== pipe || this.service.state().sessionId !== id)
            return;
          // Keep only packets already received. Serialize the last clip before
          // marking interruption, including when stop and device loss race.
          this.pipe = undefined;
          this.flush(id);
          // Stop and pause already await this queue. Replacing transition here
          // would make later callers wait outside the stop deadline.
          this.writing = this.writing.then(() => this.fail(id, error));
        });
        try {
          await pipe.ready;
        } catch (error) {
          if (generation === this.generation) throw error;
          return;
        } finally {
          this.opening = undefined;
        }
        if (
          generation !== this.generation ||
          this.service.state().sessionId !== id
        ) {
          if (this.pipe === pipe) this.abort();
          return;
        }
        if (this.pipe === pipe) this.service.audioStarted(id);
      })
      .catch((error) => this.fail(id, error));
    if (action === "stop") {
      // Includes device drain (2.5s), an in-flight encode and the tail (4s each).
      let timer: ReturnType<typeof setTimeout>;
      const timeout = new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          if (this.service.state().sessionId === id) {
            this.writing = Promise.resolve();
            this.fail(id, new Error("全天采集收尾超时，尾段可能未保存"));
          }
          resolve();
        }, 15000);
      });
      this.transition = Promise.race([this.transition, timeout]).finally(() =>
        clearTimeout(timer),
      );
    }
  }

  private flush(id: string) {
    if (!this.bytes) return;
    const pcm = Buffer.concat(this.chunks, this.bytes);
    const native = { start: this.startMs, end: this.startMs + this.bytes / 96 };
    const offset = this.wallOffset;
    const start = new Date(Math.floor(native.start + offset)).toISOString();
    const end = new Date(Math.floor(native.end + offset)).toISOString();
    const vad = this.speech ? "speech" : "silence";
    const seq = this.seq++;
    this.reset();
    this.writing = this.writing
      .then(async () => {
        if (this.service.state().sessionId !== id) return;
        const encoded = await this.encode(pcm);
        if (Math.abs(Date.now() - captureNow() - offset) > 1000)
          throw new Error("系统时间已变更，已中断全天采集");
        if (this.service.state().sessionId === id && this.discarded !== id)
          this.service.appendAudio(id, seq, start, end, encoded, vad, native);
      })
      .catch((error) => this.fail(id, error));
  }

  private reset() {
    this.chunks = [];
    this.bytes = 0;
    this.speech = false;
  }
  abort() {
    this.pipe?.abort();
    this.opening = this.pipe = undefined;
    this.reset();
  }
  private fail(id: string, error: unknown) {
    if (this.service.state().sessionId !== id) return;
    this.abort();
    this.onError();
    this.service.audioError(
      id,
      error instanceof Error ? error.message : "全天采集失败",
    );
  }
}
