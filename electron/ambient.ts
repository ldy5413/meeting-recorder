import { desktopCapturer, nativeImage, powerMonitor } from "electron";
import {
  captureNow,
  mapDisplays,
  nativeRequest,
  syntheticCapture,
  useNativeCapture,
} from "./native-worker";
import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  unlinkSync,
  writeFileSync,
  existsSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import { renameSync } from "node:fs";
import {
  ambientDefaults,
  cleanupBefore,
  captureMode,
  matchesAmbientWindow,
  type AmbientClip,
  type AmbientEvent,
  type AmbientFrame,
  type AmbientSettings,
  type AmbientState,
  type AmbientCandidate,
  type AmbientPromotion,
  type AmbientSummary,
  type AmbientTranscript,
} from "../shared/ambient";
import { AmbientCandidateTracker } from "../shared/ambient-candidate";
import type { Store } from "./store";
import type { LocalAsrRunner } from "./local-asr";
import type { Services } from "./services";
import type { Settings } from "../shared/types";
import { materializeAmbientAudio } from "./ambient-promotion";
import { readActiveWindow, type ActiveWindow } from "./windows-active-window";

const audioChunkLimit = 64 * 1024 * 1024;

type Runtime = {
  sessionId: string;
  status: AmbientState["status"];
  audioSeq: number;
  screenshotTimer?: ReturnType<typeof setInterval>;
  windowTimer?: ReturnType<typeof setInterval>;
  started?: boolean;
  checking?: boolean;
  generation: number;
  activity?: AmbientClip["activity"];
  pauseBoundary?: {
    at: string;
    monotonic: number;
    activity: AmbientClip["activity"];
    discardTail: boolean;
  };
  activeWindow?: ActiveWindow;
  stopTimer?: ReturnType<typeof setTimeout>;
};

export class AmbientService {
  private runtime?: Runtime;
  // A device or encoder failure ends the runtime, not the user's pause.
  private manual = false;
  get manuallyPaused() {
    return this.manual;
  }
  private locked = false;
  private inCall = false;
  private stoppingInterrupted = false;
  private readonly candidates = new AmbientCandidateTracker();
  private lastSummary: AmbientSummary = {
    sessionId: null,
    audioClipCount: 0,
    screenshotCount: 0,
    transcriptCount: 0,
    totalBytes: 0,
    lastAudioAt: null,
    lastScreenshotAt: null,
  };
  private current: AmbientState = {
    sessionId: null,
    status: "off",
    startedAt: null,
    pausedAt: null,
  };
  private transcriptionTail: Promise<void> | undefined;

  get busy() {
    return !!this.runtime || !!this.transcriptionTail;
  }

  constructor(
    private store: Store,
    private library: () => string,
    private settings: () => Pick<
      Settings,
      "ambient" | "asrProtocol" | "asrModel"
    >,
    private send: (command: {
      action: "start" | "stop" | "pause" | "resume";
      sessionId?: string;
    }) => void,
    private localAsr?: LocalAsrRunner,
    private statusChanged: () => void = () => {},
    private remoteAsr?: Services["transcribeAmbient"],
  ) {}

  private remoteQueue = new AbortController();
  cancelRemoteTranscriptions() {
    this.remoteQueue.abort(new Error("远程转写授权或配置已变更"));
    this.remoteQueue = new AbortController();
  }

  private meetingActive = false;

  state(): AmbientState {
    return {
      ...this.current,
      activeWindow: this.runtime?.activeWindow,
      meetingActive: this.meetingActive,
      resumeAfterMeeting:
        this.meetingActive &&
        !!this.runtime &&
        !this.manual &&
        this.runtime.status !== "stopping",
    };
  }

  // A meeting temporarily owns the devices without changing the user's manual pause.
  setMeetingActive(active: boolean) {
    if (this.meetingActive === active) return;
    this.meetingActive = active;
    const runtime = this.runtime;
    if (active && runtime && !this.manual) this.hold(runtime, "paused", true);
    else if (!active) void this.updateWindow();
    this.statusChanged();
  }

  candidate(): AmbientCandidate | undefined {
    return this.candidates.candidate;
  }

  restoreCandidate(candidate?: AmbientCandidate) {
    this.candidates.restore(candidate);
  }

  summary(): AmbientSummary {
    const sessionId = this.runtime?.sessionId ?? this.lastSummary.sessionId;
    if (!sessionId) return this.lastSummary;
    this.lastSummary = this.store.ambientSummary(sessionId);
    return this.lastSummary;
  }

  start() {
    if (this.runtime) return this.state();
    const settings = this.settings().ambient ?? ambientDefaults;
    const session = this.store.createAmbientSession(settings);
    this.manual = false;
    const runtime: Runtime = {
      sessionId: session.id,
      status: "starting",
      generation: 0,
      audioSeq: 0,
    };
    this.runtime = runtime;
    this.current = {
      sessionId: session.id,
      status: "starting",
      startedAt: session.startedAt,
      pausedAt: null,
    };
    this.candidates.restore(undefined);
    this.inCall = false;
    runtime.screenshotTimer = setInterval(
      () => void this.captureScreens(),
      settings.screenshotIntervalSeconds * 1000,
    );
    runtime.windowTimer = setInterval(() => void this.updateWindow(), 2000);
    void this.updateWindow();
    return this.state();
  }

  stop(interrupted = false) {
    const runtime = this.runtime;
    if (!runtime) return this.state();
    if (runtime.status === "stopping") return this.state();
    this.stoppingInterrupted = interrupted;
    runtime.status = "stopping";
    this.current.status = "stopping";
    this.statusChanged();
    runtime.generation++;
    if (runtime.screenshotTimer) clearInterval(runtime.screenshotTimer);
    if (runtime.windowTimer) clearInterval(runtime.windowTimer);
    if (!runtime.started) {
      this.finishStop(false);
      return this.state();
    }
    this.send({ action: "stop" });
    // NativeAmbient owns its total drain/encode deadline and acknowledges stop.
    if (useNativeCapture()) return this.state();
    runtime.stopTimer = setTimeout(() => this.finishStop(true), 5000);
    runtime.stopTimer.unref();
    return this.state();
  }

  pause() {
    if (this.runtime) {
      this.manual = true;
      this.hold(this.runtime, "paused");
    }
    return this.state();
  }

  resume() {
    if (this.meetingActive) return this.state();
    if (this.runtime) this.manual = false;
    void this.updateWindow();
    return this.state();
  }

  screenLocked(locked: boolean) {
    this.locked = locked;
    if (locked && this.runtime && !this.manual)
      this.hold(this.runtime, "locked");
    else void this.updateWindow();
  }

  private hold(
    runtime: Runtime,
    reason: "paused" | "excluded" | "idle" | "locked",
    forMeeting = false,
  ) {
    if (runtime.status === "stopping" || runtime.status === reason) return;
    const wasActive = !this.current.pausedAt;
    runtime.generation++;
    this.current.pausedAt = new Date().toISOString();
    if (wasActive)
      runtime.pauseBoundary = {
        at: this.current.pausedAt,
        monotonic: captureNow(),
        activity: runtime.activity,
        discardTail: reason !== "idle" && !forMeeting,
      };
    else if (runtime.pauseBoundary && reason !== "idle")
      runtime.pauseBoundary.discardTail = true;
    runtime.activeWindow = undefined;
    runtime.activity = undefined;
    runtime.status = this.current.status = reason;
    this.candidates.interrupted(this.current.pausedAt);
    this.persistCandidate();
    this.recordEvent(
      reason === "paused" ? "pause" : reason,
      forMeeting ? "meeting" : undefined,
    );
    this.statusChanged();
    if (wasActive && runtime.started) this.send({ action: "pause" });
  }

  audioStarted(sessionId: string) {
    const runtime = this.assertActive(sessionId);
    if (runtime.status !== "starting") return;
    runtime.pauseBoundary = undefined;
    runtime.status = this.current.status = "recording";
    this.statusChanged();
    if (this.inCall) this.callStarted();
    void this.captureScreens();
  }

  appendAudio(
    sessionId: string,
    seq: number,
    startedAt: string,
    endedAt: string,
    data: Uint8Array,
    vad: AmbientClip["vad"],
    native?: { start: number; end: number },
  ) {
    const runtime = this.assertActive(sessionId);
    if (seq !== runtime.audioSeq)
      throw new Error("全天音频片段顺序不一致，已停止保存");
    if (!data.length || data.length > audioChunkLimit)
      throw new Error("全天音频片段超过大小限制");
    // A pause flushes the last recording asynchronously, before the next audio.start.
    const boundary = runtime.pauseBoundary;
    // A WebM payload cannot be trimmed by changing its timestamps. Drop segments
    // crossing a privacy boundary before writing any bytes or queuing transcription.
    if (
      boundary &&
      (native
        ? native.start >= boundary.monotonic ||
          (boundary.discardTail && native.end >= boundary.monotonic)
        : startedAt >= boundary.at ||
          (boundary.discardTail && endedAt >= boundary.at))
    ) {
      runtime.audioSeq++;
      return;
    }
    if (!native && boundary && endedAt > boundary.at) endedAt = boundary.at;
    const directory = this.audioDirectory(sessionId);
    const file = `${sessionId}-${seq}.webm`;
    const path = join(directory, file);
    writeFileSync(path, Buffer.from(data), { flag: "wx" });
    const clip: AmbientClip = {
      id: randomUUID(),
      sessionId,
      file,
      startedAt,
      endedAt,
      bytes: data.byteLength,
      sequence: seq,
      vad,
      activity: boundary?.activity ?? runtime.activity,
      retained: false,
    };
    try {
      this.store.putAmbientClip(clip);
    } catch (error) {
      this.removeIfExists(path);
      throw error;
    }
    runtime.audioSeq++;
    if (clip.vad === "speech") void this.enqueueTranscript(clip);
    return clip;
  }

  resumeTranscriptions() {
    const prefs = this.settings().ambient ?? ambientDefaults;
    if (!prefs.transcriptionEnabled) return;
    const { missing, pending } = this.store.pendingAmbientAudio();
    // Never infer upload consent for historical clips or replay a restored backup.
    if (!prefs.remoteAsrUrl)
      for (const clip of missing) void this.enqueueTranscript(clip);
    for (const { transcript, clip } of pending) {
      if (transcript.provider === "remote" || prefs.remoteAsrUrl) {
        transcript.status = "failed";
        transcript.error =
          transcript.provider === "remote"
            ? "远程转写已中断，请手动重试"
            : "本地转写已停止，请切回本地后重试";
        transcript.updatedAt = new Date().toISOString();
        this.store.putAmbientTranscript(transcript);
        continue;
      }
      transcript.status = "queued";
      transcript.error = null;
      transcript.updatedAt = new Date().toISOString();
      this.store.putAmbientTranscript(transcript);
      if (clip) void this.enqueueTranscript(clip, transcript);
    }
  }

  private enqueueTranscript(clip: AmbientClip, existing?: AmbientTranscript) {
    const config = this.settings();
    const prefs = config.ambient ?? ambientDefaults;
    if (!prefs.transcriptionEnabled) return;
    if (existing?.status === "complete") return;
    const remoteUrl = prefs.remoteAsrUrl;
    const protocol = config.asrProtocol ?? "jobs";
    const signal = remoteUrl
      ? this.remoteQueue.signal
      : new AbortController().signal;
    if (!existing && this.store.ambientTranscriptForClip(clip.id)) return;
    const transcript: AmbientTranscript = existing ?? {
      id: randomUUID(),
      clipId: clip.id,
      sessionId: clip.sessionId,
      startedAt: clip.startedAt,
      endedAt: clip.endedAt,
      language: prefs.transcriptionLanguage,
      provider: remoteUrl ? "remote" : "cpu",
      remoteUrl,
      protocol: remoteUrl ? protocol : undefined,
      status: "queued",
      segments: [],
      text: "",
      model: remoteUrl
        ? protocol === "openai"
          ? (config.asrModel?.trim() ?? "")
          : "jobs"
        : prefs.transcriptionLanguage === "zh"
          ? "qwen3-0.6b-int8"
          : "sensevoice-int8",
      error: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    this.store.putAmbientTranscript(transcript);
    const run = (this.transcriptionTail ?? Promise.resolve()).then(async () => {
      transcript.status = "running";
      transcript.updatedAt = new Date().toISOString();
      this.store.putAmbientTranscript(transcript);
      try {
        signal.throwIfAborted();
        const audio = join(this.audioPath(clip.sessionId), clip.file);
        if (transcript.provider === "remote") {
          if (!this.remoteAsr) throw new Error("远程转写服务不可用");
          transcript.segments = await this.remoteAsr(audio, transcript, signal);
        } else {
          if (this.settings().ambient?.remoteAsrUrl)
            throw new Error("本地转写已停止，请切回本地后重试");
          if (!this.localAsr)
            throw new Error("本地转写组件不完整，请重新安装包含语音模型的版本");
          const result = await this.localAsr.run({
            audio,
            language: transcript.language,
            task: "transcribe",
            keywords: [],
            segments: [],
            speakers: {},
            signal,
            progress: () => {},
            ambient: true,
          });
          transcript.segments =
            result.segments as AmbientTranscript["segments"];
        }
        transcript.text = transcript.segments
          .map((segment) => segment.text)
          .filter(Boolean)
          .join(" ");
        transcript.status = "complete";
        transcript.error = null;
      } catch (error) {
        transcript.status = "failed";
        transcript.error =
          error instanceof Error ? error.message : String(error);
      }
      transcript.updatedAt = new Date().toISOString();
      this.store.putAmbientTranscript(transcript);
    });
    const tail = run
      .catch(() => {})
      .finally(() => {
        if (this.transcriptionTail === tail) this.transcriptionTail = undefined;
      });
    this.transcriptionTail = tail;
    return run;
  }

  setVad(sessionId: string, vad: AmbientClip["vad"]) {
    this.assertActive(sessionId);
    if (vad === "speech") {
      this.candidates.speech(new Date().toISOString());
      this.persistCandidate();
    }
  }

  callLost() {
    this.inCall = false;
  }

  callStarted() {
    if (!this.runtime || this.runtime.status === "stopping") return;
    this.inCall = true;
    if (this.runtime.status !== "recording") {
      void this.updateWindow();
      return;
    }
    const candidate = this.candidates.callStarted(new Date().toISOString());
    candidate.sessionId = this.runtime.sessionId;
    this.persistCandidate();
  }

  callEnded() {
    this.inCall = false;
    this.candidates.callEnded(new Date().toISOString());
    this.persistCandidate();
  }

  async ignoreCandidate() {
    this.candidates.ignore(new Date().toISOString());
    this.persistCandidate();
    return this.candidate();
  }

  retryTranscript(id: string) {
    const transcript = this.store
      .ambientTranscripts()
      .find((item) => item.id === id);
    if (!transcript) throw new Error("环境转写不存在");
    const prefs = this.settings().ambient;
    if (
      transcript.status !== "failed" ||
      !prefs?.transcriptionEnabled ||
      (transcript.provider === "remote"
        ? !prefs.remoteAsrUrl || prefs.remoteAsrUrl !== transcript.remoteUrl
        : !!prefs.remoteAsrUrl)
    )
      throw new Error("请先启用该片段原来的转写方式和服务");
    const clip = this.store
      .ambientClips()
      .find((item) => item.id === transcript.clipId);
    if (!clip) throw new Error("环境音频片段不存在");
    transcript.status = "queued";
    transcript.error = null;
    transcript.updatedAt = new Date().toISOString();
    this.store.putAmbientTranscript(transcript);
    void this.enqueueTranscript(clip, transcript);
    return transcript;
  }

  async confirmCandidate() {
    const candidate = this.candidate();
    if (!candidate || !["candidate", "ended"].includes(candidate.status))
      throw new Error("当前没有可确认的会议候选");
    const confirmedAt = new Date();
    const bufferEnd =
      candidate.status === "ended" && candidate.endedAt
        ? new Date(candidate.endedAt)
        : confirmedAt;
    const bufferStart = new Date(
      Math.max(
        Date.parse(candidate.startedAt),
        bufferEnd.getTime() - 2 * 60 * 1000,
      ),
    );
    if (this.runtime) await this.stopAndWait();
    const clips = this.store
      .ambientClips(candidate.sessionId)
      .filter(
        (clip) =>
          Date.parse(clip.endedAt) > bufferStart.getTime() &&
          Date.parse(clip.startedAt) < bufferEnd.getTime(),
      );
    const frames = this.store
      .ambientFrames(candidate.sessionId)
      .filter(
        (frame) =>
          Date.parse(frame.capturedAt) >= bufferStart.getTime() &&
          Date.parse(frame.capturedAt) <= bufferEnd.getTime(),
      );
    if (!clips.length) throw new Error("候选会议没有可提升的音频片段");
    const meetingAudio = join(this.library(), "audio");
    mkdirSync(meetingAudio, { recursive: true });
    const temporary = join(meetingAudio, `${candidate.id}-ambient.wav`);
    try {
      await materializeAmbientAudio(
        clips.map((clip) => ({
          path: join(this.audioPath(candidate.sessionId), clip.file),
          startedAt: clip.startedAt,
          endedAt: clip.endedAt,
        })),
        bufferStart,
        bufferEnd,
        temporary,
      );
      if (this.candidate() !== candidate || candidate.meetingId)
        throw new Error("该候选已关联会议，请刷新后查看。");
      const meeting = this.store.createMeeting(
        `自动会议 ${bufferStart.toLocaleString()}`,
        null,
        bufferStart.toISOString(),
      );
      const file = `${meeting.id}.wav`;
      renameSync(temporary, join(meetingAudio, file));
      const promotion: AmbientPromotion = {
        candidateId: candidate.id,
        sessionId: candidate.sessionId,
        bufferStart: bufferStart.toISOString(),
        bufferEnd: bufferEnd.toISOString(),
        clips: clips.map((clip) => ({
          id: clip.id,
          file: clip.file,
          startedAt: clip.startedAt,
          endedAt: clip.endedAt,
          offsetSeconds: Math.max(
            0,
            (Date.parse(clip.startedAt) - bufferStart.getTime()) / 1000,
          ),
        })),
        frames: frames.map((frame) => ({
          id: frame.id,
          file: frame.file,
          capturedAt: frame.capturedAt,
          offsetSeconds:
            (Date.parse(frame.capturedAt) - bufferStart.getTime()) / 1000,
        })),
      };
      meeting.audio = file;
      meeting.sampleRate = 48000;
      meeting.status = "ready";
      meeting.ambientSource = promotion;
      this.store.put("meetings", meeting);
      this.candidates.confirm(
        confirmedAt.toISOString(),
        bufferStart.toISOString(),
        meeting.id,
        bufferEnd.toISOString(),
      );
      this.candidates.promote();
      this.persistCandidate();
      return meeting;
    } catch (error) {
      this.removeIfExists(temporary);
      throw error;
    }
  }

  private persistCandidate() {
    const candidate = this.candidate();
    if (!candidate || !candidate.sessionId) return;
    this.store.putAmbientCandidate(candidate);
  }

  private async stopAndWait() {
    if (!this.runtime) return;
    this.stop();
    const deadline = performance.now() + (useNativeCapture() ? 16000 : 6000);
    while (this.runtime && performance.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 50));
    if (this.runtime || this.current.status === "error")
      throw new Error("全天记录没有及时停止，未提升会议候选");
  }

  audioError(sessionId: string, message: string) {
    const runtime = this.runtime;
    if (!runtime || runtime.sessionId !== sessionId) return;
    this.lastSummary = this.summary();
    this.candidates.interrupted(new Date().toISOString());
    this.persistCandidate();
    if (runtime.stopTimer) clearTimeout(runtime.stopTimer);
    this.recordEvent("error", message);
    if (runtime.screenshotTimer) clearInterval(runtime.screenshotTimer);
    if (runtime.windowTimer) clearInterval(runtime.windowTimer);
    this.store.finishAmbientSession(runtime.sessionId, true);
    this.runtime = undefined;
    this.stoppingInterrupted = false;
    this.current = {
      sessionId: null,
      status: "error",
      startedAt: null,
      pausedAt: null,
      lastError: message,
    };
    this.statusChanged();
  }

  audioStopped(sessionId: string) {
    const runtime = this.runtime;
    if (!runtime || runtime.sessionId !== sessionId) return;
    if (runtime.status !== "stopping") return;
    this.finishStop(false);
  }

  private finishStop(fallbackInterrupted: boolean) {
    const runtime = this.runtime;
    if (!runtime) return;
    this.lastSummary = this.summary();
    if (runtime.stopTimer) clearTimeout(runtime.stopTimer);
    this.store.finishAmbientSession(
      runtime.sessionId,
      this.stoppingInterrupted || fallbackInterrupted,
    );
    this.runtime = undefined;
    this.stoppingInterrupted = false;
    this.current = {
      sessionId: null,
      status: "off",
      startedAt: null,
      pausedAt: null,
    };
    this.statusChanged();
  }

  cleanup(now = new Date()) {
    const settings = this.settings().ambient ?? ambientDefaults;
    const cutoff = cleanupBefore(now, settings.retentionDays).getTime();
    for (const clip of this.store.ambientClips()) {
      if (clip.retained || Date.parse(clip.endedAt) >= cutoff) continue;
      this.removeIfExists(join(this.audioPath(clip.sessionId), clip.file));
    }
    for (const frame of this.store.ambientFrames()) {
      if (Date.parse(frame.capturedAt) >= cutoff) continue;
      this.removeIfExists(join(this.framePath(frame.sessionId), frame.file));
    }
  }

  private async updateWindow() {
    const runtime = this.runtime;
    if (
      !runtime ||
      runtime.checking ||
      this.meetingActive ||
      this.manual ||
      runtime.status === "stopping"
    )
      return;
    const generation = runtime.generation;
    const mode = captureMode(
      false,
      this.locked || powerMonitor.getSystemIdleState(300) === "locked",
      false,
      powerMonitor.getSystemIdleTime(),
      this.inCall,
    );
    if (mode !== "recording") return this.hold(runtime, mode);
    runtime.checking = true;
    const active = await readActiveWindow();
    runtime.checking = false;
    if (this.runtime !== runtime || generation !== runtime.generation) return;
    const prefs = this.settings().ambient ?? ambientDefaults;
    const excluded = active
      ? matchesAmbientWindow(active, prefs.excludedWindows)
      : prefs.excludedWindows.length > 0;
    const idleSeconds = powerMonitor.getSystemIdleTime();
    const next = captureMode(
      !!this.manual,
      this.locked || powerMonitor.getSystemIdleState(300) === "locked",
      excluded,
      idleSeconds,
      this.inCall,
    );
    if (next !== "recording") return this.hold(runtime, next);
    runtime.activeWindow = active;
    runtime.activity = {
      app: active?.process,
      title: prefs.captureWindowTitles
        ? active?.title.trim().slice(0, 120)
        : undefined,
      idleSeconds,
      call: this.inCall,
    };
    if (this.current.pausedAt) {
      this.recordEvent(runtime.status === "excluded" ? "included" : "resume");
      this.current.pausedAt = null;
      runtime.status = this.current.status = "starting";
    } else if (runtime.started) return;
    this.send(
      runtime.started
        ? { action: "resume" }
        : { action: "start", sessionId: runtime.sessionId },
    );
    runtime.started = true;
    this.statusChanged();
  }

  private async captureScreens() {
    const runtime = this.runtime;
    if (!runtime || runtime.status !== "recording") return;
    const generation = runtime.generation;
    try {
      const before = this.settings().ambient ?? ambientDefaults;
      if (before.excludedWindows.length) {
        const active = await readActiveWindow();
        if (this.runtime !== runtime || generation !== runtime.generation)
          return;
        if (!active || matchesAmbientWindow(active, before.excludedWindows))
          return this.hold(runtime, "excluded");
      }
      const regions = before.redactedRegions;
      const sources = await captureDisplays(regions);
      if (
        this.runtime !== runtime ||
        generation !== runtime.generation ||
        runtime.status !== "recording"
      )
        return;
      let settings = this.settings().ambient ?? ambientDefaults;
      if (settings.excludedWindows.length) {
        const active = await readActiveWindow();
        if (this.runtime !== runtime || generation !== runtime.generation)
          return;
        settings = this.settings().ambient ?? ambientDefaults;
        if (
          settings.excludedWindows.length &&
          (!active || matchesAmbientWindow(active, settings.excludedWindows))
        ) {
          this.hold(runtime, "excluded");
          return;
        }
      }
      if (
        !settings.enabled ||
        !settings.consent ||
        JSON.stringify(regions) !== JSON.stringify(settings.redactedRegions) ||
        powerMonitor.getSystemIdleState(300) === "locked"
      )
        return;
      for (const source of sources) {
        if (!source.width || !source.height) continue;
        const file = `${runtime.sessionId}-${randomUUID()}.jpg`;
        writeFileSync(
          join(this.frameDirectory(runtime.sessionId), file),
          source.jpeg,
          {
            flag: "wx",
          },
        );
        const frame: AmbientFrame = {
          id: randomUUID(),
          sessionId: runtime.sessionId,
          displayId: source.id,
          displayName: source.name,
          file,
          capturedAt: new Date().toISOString(),
          width: source.width,
          height: source.height,
          excluded: false,
        };
        this.store.putAmbientFrame(frame);
      }
    } catch (error) {
      this.recordEvent(
        "error",
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  private recordEvent(kind: AmbientEvent["kind"], detail?: string) {
    if (!this.runtime) return;
    this.store.putAmbientEvent({
      id: randomUUID(),
      sessionId: this.runtime.sessionId,
      at: new Date().toISOString(),
      kind,
      detail,
    });
  }

  private assertActive(sessionId: string) {
    if (!this.runtime || this.runtime.sessionId !== sessionId)
      throw new Error("全天记录会话已停止");
    return this.runtime;
  }

  private audioPath(sessionId: string) {
    const session = this.store.ambientSession(sessionId);
    return join(
      this.rootDirectory(session.settings, false),
      "audio",
      sessionId,
    );
  }

  private audioDirectory(sessionId: string) {
    const directory = this.audioPath(sessionId);
    mkdirSync(directory, { recursive: true });
    return directory;
  }

  private framePath(sessionId: string) {
    const session = this.store.ambientSession(sessionId);
    return join(
      this.rootDirectory(session.settings, false),
      "frames",
      sessionId,
    );
  }

  private frameDirectory(sessionId: string) {
    const directory = this.framePath(sessionId);
    mkdirSync(directory, { recursive: true });
    return directory;
  }

  private rootDirectory(settings?: AmbientSettings, create = true) {
    const configured =
      settings?.storageDirectory?.trim() ??
      this.settings().ambient?.storageDirectory?.trim();
    const directory = configured || join(this.library(), "ambient");
    if (create) mkdirSync(directory, { recursive: true });
    return directory;
  }

  private removeIfExists(path: string) {
    try {
      if (existsSync(path)) unlinkSync(path);
    } catch {
      /* The next cleanup can retry a file on a temporarily unavailable path. */
    }
  }
}

async function captureDisplays(regions: AmbientSettings["redactedRegions"]) {
  if (syntheticCapture()) return [];
  const native = useNativeCapture();
  const sources = await desktopCapturer.getSources({
    types: ["screen"],
    thumbnailSize: native
      ? { width: 0, height: 0 }
      : { width: 1600, height: 900 },
  });
  if (!native)
    return sources.map(({ id, name, thumbnail }) => ({
      id,
      name,
      ...thumbnail.getSize(),
      jpeg: redact(thumbnail, id, regions).toJPEG(82),
    }));
  const { screen } = await import("electron");
  const physical = (await nativeRequest("monitors")) as Electron.Rectangle[];
  const displays = mapDisplays(
    sources,
    screen.getAllDisplays(),
    physical,
    (rect) => screen.screenToDipRect(null, rect),
  );
  const frames = (await nativeRequest("screens", { displays, regions })) as {
    id: string;
    name: string;
    width: number;
    height: number;
    jpeg: string;
  }[];
  return frames.map((frame) => ({
    ...frame,
    jpeg: Buffer.from(frame.jpeg, "base64"),
  }));
}

function redact(
  image: Electron.NativeImage,
  displayId: string,
  regions: AmbientSettings["redactedRegions"],
) {
  const matching = regions.filter((region) => region.displayId === displayId);
  if (!matching.length) return image;
  const size = image.getSize();
  const bitmap = Buffer.from(image.toBitmap());
  for (const region of matching) {
    const left = Math.max(0, Math.floor(region.x * size.width));
    const top = Math.max(0, Math.floor(region.y * size.height));
    const right = Math.min(
      size.width,
      Math.ceil((region.x + region.width) * size.width),
    );
    const bottom = Math.min(
      size.height,
      Math.ceil((region.y + region.height) * size.height),
    );
    for (let y = top; y < bottom; y++)
      for (let x = left; x < right; x++) {
        const offset = (y * size.width + x) * 4;
        bitmap[offset] = 0;
        bitmap[offset + 1] = 0;
        bitmap[offset + 2] = 0;
        bitmap[offset + 3] = 255;
      }
  }
  return nativeImage.createFromBitmap(bitmap, size);
}
