import { localizeMessage, t as tr } from "./i18n";
import type { Bridge } from "../shared/types";
import {
  monitorSpeech,
  type SpeechListener,
  type SpeechMonitor,
} from "./speech-monitor";
export class Recorder {
  context!: AudioContext;
  node!: AudioWorkletNode;
  streams: MediaStream[] = [];
  pending = Promise.resolve();
  seq = 0;
  queued = 0;
  id: string | null = null;
  closed = false;
  stopping = false;
  paused = false;
  inputToken?: string;
  private meterTimer?: ReturnType<typeof setTimeout>;
  private speech?: SpeechMonitor;
  private stopPromise?: Promise<void>;
  acks = new Map<string, () => void>();
  constructor(
    private bridge: Bridge,
    private levels: (v: number[]) => void,
    private failure: (message: string) => void,
    private onSpeech?: SpeechListener,
  ) {}
  async prepare(deviceId: string, system: boolean, microphone: boolean) {
    try {
      if (
        this.bridge.supportsMeetingInput &&
        microphone &&
        system &&
        !deviceId
      ) {
        const token = await this.bridge.invoke({
          op: "record.input.prepare",
          screen: false,
          microphone,
          system,
          deviceId: "",
        });
        if (this.closed) throw new Error(tr("已取消设备检查"));
        if (token) {
          this.inputToken = token;
          void this.readInput(token);
          return;
        }
      }
      const mic = await navigator.mediaDevices.getUserMedia({
        audio: {
          deviceId: deviceId ? { exact: deviceId } : undefined,
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: true,
        },
        video: false,
      });
      if (this.closed) {
        mic.getTracks().forEach((t) => t.stop());
        throw new Error(tr("已取消设备检查"));
      }
      this.streams.push(mic);
      if (system) {
        const stream = await navigator.mediaDevices.getDisplayMedia({
          audio: true,
          video: { width: 320, height: 240, frameRate: 1 },
        });
        if (this.closed) {
          stream.getTracks().forEach((t) => t.stop());
          throw new Error(tr("已取消设备检查"));
        }
        this.streams.push(stream);
        if (!stream.getAudioTracks().length)
          throw new Error(
            tr("未获得系统音轨，请检查系统声音权限或选择仅麦克风"),
          );
      }
      this.context = new AudioContext({ sampleRate: 48000 });
      await this.context.audioWorklet.addModule(
        new URL("./recorder-worklet.js", document.baseURI).href,
      );
      if (this.closed) throw new Error(tr("已取消设备检查"));
      this.node = new AudioWorkletNode(this.context, "meeting-capture", {
        numberOfInputs: 2,
        numberOfOutputs: 1,
        outputChannelCount: [1],
      });
      const sources = this.streams.map((s, i) => {
        const source = this.context.createMediaStreamSource(
          new MediaStream(s.getAudioTracks()),
        );
        source.connect(this.node, 0, i);
        s.getAudioTracks().forEach((t) => {
          t.onended = () => this.fail(tr("录音设备已断开，已保存收到的音频。"));
          t.onmute = () =>
            this.failure(tr("音轨暂时静音：请检查设备、权限或系统休眠状态。"));
        });
        return source;
      });
      this.speech = await monitorSpeech(this.context, sources, this.onSpeech);
      if (this.closed) {
        this.speech?.dispose();
        throw new Error(tr("已取消设备检查"));
      }
      // The worklet outputs silence; connecting it keeps processing alive without speaker feedback.
      this.node.connect(this.context.destination);
      this.node.port.onmessage = ({ data }) => {
        if (data.ack) {
          this.acks.get(data.ack)?.();
          this.acks.delete(data.ack);
          return;
        }
        if (data.levels) {
          this.levels(data.levels);
          return;
        }
        if (!data.mic || !this.id) return;
        const id = this.id,
          seq = this.seq++;
        this.queued++;
        this.pending = this.pending
          .then(async () => {
            await this.bridge.invoke({
              op: "record.chunk",
              id,
              seq,
              mic: new Uint8Array(data.mic),
              system: new Uint8Array(data.system),
            });
          })
          .catch((e) => {
            this.fail(tr("音频保存失败：{p0}", { p0: e.message }));
          })
          .finally(() => this.queued--);
        if (this.queued > 8)
          this.fail(tr("磁盘写入跟不上录音速度，已停止并保留已落盘部分。"));
      };
      await this.context.resume();
    } catch (e) {
      await this.dispose();
      throw e;
    }
  }
  private async readInput(token: string) {
    try {
      const { levels, speech } = await this.bridge.invoke({
        op: "record.input.read",
        token,
      });
      if (this.closed || this.stopping) return;
      this.levels(levels);
      if (this.id && !this.paused && speech !== undefined)
        this.onSpeech?.(speech);
      this.meterTimer = setTimeout(() => void this.readInput(token), 100);
    } catch (error) {
      if (!this.closed && !this.stopping)
        this.fail(localizeMessage((error as Error).message));
    }
  }
  async start(id: string) {
    if (this.closed || this.stopping)
      throw new Error(tr("设备检查已结束，请重新检查"));
    if (this.inputToken) {
      this.pending = this.bridge
        .invoke({
          op: "record.start",
          id,
          sampleRate: 48000,
          inputToken: this.inputToken,
        })
        .then(() => {
          this.id = id;
        });
      return this.pending;
    }
    await this.bridge.invoke({
      op: "record.start",
      id,
      sampleRate: this.context.sampleRate,
    });
    this.id = id;
    this.node.port.postMessage({ active: true });
    this.speech?.setActive(true);
  }
  async active(value: boolean) {
    if (this.inputToken) {
      const token = this.inputToken;
      this.pending = this.pending.then(() =>
        this.bridge.invoke({ op: "record.input.pause", token, paused: !value }),
      );
      return this.pending;
    }
    const token = crypto.randomUUID();
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.acks.delete(token);
        reject(new Error(tr("录音线程无响应，已落盘音频可在重启后恢复")));
      }, 5000);
      this.acks.set(token, () => {
        clearTimeout(timer);
        resolve();
      });
      this.node.port.postMessage({ active: value, token });
    });
  }
  async pause() {
    await this.active(false);
    this.speech?.setActive(false);
    await this.pending;
    this.paused = true;
  }
  async resume() {
    if (!this.inputToken) await this.context.resume();
    await this.active(true);
    this.paused = false;
    this.speech?.setActive(true);
  }
  fail(message: string) {
    if (!this.stopping) void this.stop().catch(() => this.dispose());
    this.failure(message);
  }
  stop(): Promise<void> {
    return (this.stopPromise ??= this.finish());
  }
  private async finish() {
    this.stopping = true;
    this.speech?.setActive(false);
    let interrupted = true;
    try {
      if (this.inputToken) await this.pending;
      else if (this.node) await this.active(false);
      interrupted = false;
    } finally {
      try {
        if (!this.inputToken) await this.pending;
        if (this.id)
          await this.bridge.invoke({
            op: "record.stop",
            id: this.id,
            ...(this.inputToken && { inputToken: this.inputToken }),
            interrupted,
          });
      } finally {
        await this.dispose();
      }
    }
  }
  async dispose() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.meterTimer);
    this.speech?.dispose();
    for (const s of this.streams)
      for (const t of s.getTracks()) {
        t.onended = null;
        t.onmute = null;
        t.stop();
      }
    this.node?.disconnect();
    if (this.context && this.context.state !== "closed")
      await this.context.close();
  }
}
