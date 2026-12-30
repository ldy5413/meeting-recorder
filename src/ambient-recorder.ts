import type { Bridge } from "../shared/types";
import { monitorSpeech, type SpeechMonitor } from "./speech-monitor";

const segmentMs = 30_000;

export class AmbientRecorder {
  private streams: MediaStream[] = [];
  private context?: AudioContext;
  private output?: MediaStreamAudioDestinationNode;
  private speech?: SpeechMonitor;
  private media?: MediaRecorder;
  private segmentTimer?: ReturnType<typeof setTimeout>;
  private segmentStartedAt?: string;
  private pending = Promise.resolve();
  private sessionId?: string;
  private seq = 0;
  private vad: "speech" | "silence" | "unknown" = "unknown";
  private rotating?: Promise<void>;
  private paused = false;
  private stopped = false;
  private reportingError = false;

  constructor(private bridge: Bridge) {}

  async start(sessionId: string) {
    if (this.sessionId) return;
    this.sessionId = sessionId;
    try {
      const microphone = await navigator.mediaDevices.getUserMedia({
        video: false,
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: true,
        },
      });
      this.streams.push(microphone);
      const system = await navigator.mediaDevices.getDisplayMedia({
        video: { width: 320, height: 240, frameRate: 1 },
        audio: true,
      });
      this.streams.push(system);
      for (const stream of this.streams)
        for (const track of stream.getTracks()) {
          track.onended = () => {
            void this.reportError("全天音频轨道已结束");
          };
          track.onmute = () => {
            void this.reportError("全天音频轨道已静音");
          };
        }
      const sources = [microphone, system]
        .map((stream) => {
          const context = (this.context ??= new AudioContext({
            sampleRate: 48000,
          }));
          return context.createMediaStreamSource(
            new MediaStream(stream.getAudioTracks()),
          );
        })
        .filter((source) => source.mediaStream.getAudioTracks().length);
      if (!sources.length) throw new Error("未获得可用的全天音频输入");
      const context = this.context!;
      this.output = context.createMediaStreamDestination();
      const gain = context.createGain();
      gain.gain.value = 0.5;
      sources.forEach((source) => source.connect(gain));
      gain.connect(this.output);
      this.speech = await monitorSpeech(context, sources, (speech) =>
        this.sample(speech),
      );
      await context.resume();
      await this.bridge.invoke({
        op: "ambient.audio.start",
        sessionId,
        sampleRate: context.sampleRate,
      });
      this.stopped = false;
      await this.startSegment();
    } catch (error) {
      await this.dispose();
      throw error;
    }
  }

  async pause() {
    if (this.paused || this.stopped) return;
    this.paused = true;
    this.speech?.setActive(false);
    const id = this.sessionId;
    try {
      await this.rotate();
    } finally {
      try {
        await this.dispose();
        await this.pending;
      } finally {
        this.sessionId = id;
      }
    }
  }

  async resume() {
    if (!this.paused || this.stopped || !this.sessionId) return;
    const id = this.sessionId;
    this.sessionId = undefined;
    this.paused = false;
    try {
      await this.start(id);
    } catch (error) {
      this.sessionId = id;
      await this.reportError((error as Error).message);
    }
  }

  async stop() {
    if (this.stopped) return;
    this.stopped = true;
    await this.rotate();
    await this.pending;
    if (this.sessionId)
      await this.bridge.invoke({
        op: "ambient.audio.stop",
        sessionId: this.sessionId,
      });
    await this.dispose();
  }

  private sample(speech: boolean | null) {
    if (
      this.media?.state !== "recording" ||
      !this.sessionId ||
      speech === null ||
      this.vad === "speech"
    )
      return;
    this.vad = speech ? "speech" : "silence";
    if (speech)
      void this.bridge.invoke({
        op: "ambient.audio.vad",
        sessionId: this.sessionId,
        vad: this.vad,
      });
  }

  private async startSegment() {
    if (this.stopped || !this.sessionId || !this.output) return;
    if (this.media) await this.stopMedia();
    const mimeType = ["audio/webm;codecs=opus", "audio/webm"].find((type) =>
      MediaRecorder.isTypeSupported(type),
    );
    if (!mimeType) throw new Error("此环境不支持全天音频分段录制");
    const media = new MediaRecorder(this.output.stream, {
      mimeType,
      audioBitsPerSecond: 64_000,
    });
    this.media = media;
    this.vad = "unknown";
    this.segmentStartedAt = new Date().toISOString();
    media.ondataavailable = ({ data }) => {
      if (!data.size || !this.sessionId || !this.segmentStartedAt) return;
      const sessionId = this.sessionId;
      const seq = this.seq++;
      const startedAt = this.segmentStartedAt;
      const endedAt = new Date().toISOString();
      const vad = this.vad;
      this.pending = this.pending
        .then(async () => {
          await this.bridge.invoke({
            op: "ambient.audio.chunk",
            sessionId,
            seq,
            startedAt,
            endedAt,
            vad,
            data: new Uint8Array(await data.arrayBuffer()),
          });
        })
        .catch((error) => {
          void this.reportError(
            error instanceof Error ? error.message : String(error),
          );
        });
    };
    media.onerror = () => {
      void this.reportError("全天音频编码器中断");
    };
    media.start();
    this.speech?.setActive(true);
    this.segmentTimer = setTimeout(() => void this.rotate(), segmentMs);
  }

  private rotate() {
    return (this.rotating ??= this.stopMedia()
      .then(() => {
        if (!this.stopped && !this.paused) return this.startSegment();
      })
      .finally(() => {
        this.rotating = undefined;
      }));
  }

  private stopMedia() {
    const media = this.media;
    if (!media || media.state === "inactive") {
      this.media = undefined;
      return Promise.resolve();
    }
    clearTimeout(this.segmentTimer);
    this.segmentTimer = undefined;
    return new Promise<void>((resolve) => {
      media.addEventListener(
        "stop",
        () => {
          if (this.media === media) this.media = undefined;
          resolve();
        },
        { once: true },
      );
      media.stop();
    });
  }

  private async reportError(message: string) {
    if (this.reportingError || this.stopped) return;
    this.reportingError = true;
    this.stopped = true;
    try {
      await this.stopMedia();
      await this.pending;
      if (this.sessionId)
        await this.bridge.invoke({
          op: "ambient.audio.error",
          sessionId: this.sessionId,
          message,
        });
    } finally {
      await this.dispose();
    }
  }

  private async dispose() {
    clearTimeout(this.segmentTimer);
    this.segmentTimer = undefined;
    this.speech?.dispose();
    this.speech = undefined;
    for (const stream of this.streams)
      stream.getTracks().forEach((track) => {
        track.onended = null;
        track.onmute = null;
        track.stop();
      });
    this.streams = [];
    if (this.context && this.context.state !== "closed")
      await this.context.close();
    this.context = undefined;
    this.output = undefined;
    this.media = undefined;
    this.sessionId = undefined;
  }
}
