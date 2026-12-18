import type {
  GuardControl,
  GuardSettings,
  GuardView,
  Reminder,
} from "../shared/recording-guard";

const twoHours = 2 * 60 * 60 * 1000;
const maxSampleGap = 2000;

/** One monotonic timeline per recording. Only a displayed reminder can expire. */
export class RecordingGuard {
  private started: number;
  private pausedAt?: number;
  private nextLong = twoHours;
  private quietSince?: number;
  private lastSample?: number;
  private waitingForAudio: number;
  private reminder?: Reminder;
  private deadline?: number;
  private unavailable = false;

  constructor(
    private settings: GuardSettings,
    private now: () => number = () => performance.now(),
    private hasAudio = true,
  ) {
    this.started = this.waitingForAudio = now();
  }

  private dismiss() {
    this.reminder = this.deadline = this.quietSince = undefined;
  }

  private lostAudio() {
    if (this.lastSample !== undefined) this.waitingForAudio = this.lastSample;
    this.quietSince = this.lastSample = undefined;
    if (this.reminder === "silence") this.dismiss();
    // Losing a track invalidates automatic saving. A call hint can still
    // be useful to someone who wants to stop manually.
    if (this.reminder === "call") this.deadline = undefined;
  }

  sample(speech: boolean | null) {
    if (this.pausedAt !== undefined) return;
    if (speech === null) return this.lostAudio();
    const now = this.now();
    if (this.lastSample !== undefined && now - this.lastSample > maxSampleGap)
      this.lostAudio();
    this.lastSample = now;
    if (speech) {
      this.quietSince = undefined;
      if (this.reminder !== "long") this.dismiss();
    } else if (this.settings.silence) {
      this.quietSince ??= now;
    }
  }

  setPaused(paused: boolean) {
    if (paused === (this.pausedAt !== undefined)) return;
    const now = this.now();
    if (paused) this.pausedAt = now;
    else {
      this.started += now - this.pausedAt!;
      this.pausedAt = undefined;
    }
    this.dismiss();
    this.lastSample = undefined;
    this.waitingForAudio = now;
  }

  control(event: GuardControl) {
    if (event.action === "unavailable") {
      this.unavailable = true;
      this.deadline = undefined;
    }
    if (this.pausedAt !== undefined) return;
    if (
      event.action === "continue" ||
      (event.action === "call-resumed" && this.reminder === "call")
    )
      this.dismiss();
    if (
      event.action === "call-ended" &&
      this.settings.callDetection &&
      this.reminder !== "call"
    ) {
      this.dismiss();
      this.reminder = "call";
    }
    if (
      event.action === "shown" &&
      !this.unavailable &&
      this.settings.autoStop &&
      (!this.hasAudio ||
        (this.lastSample !== undefined &&
          this.now() - this.lastSample <= maxSampleGap)) &&
      event.reason === this.reminder &&
      event.reason !== "long"
    ) {
      const seconds =
        event.reason === "call" ? 30 : this.settings.countdownSeconds;
      this.deadline ??= this.now() + seconds * 1000;
    }
  }

  view(): GuardView {
    const now = this.pausedAt ?? this.now();
    const active = now - this.started;
    if (this.lastSample !== undefined && now - this.lastSample > maxSampleGap)
      this.lostAudio();
    if (
      this.pausedAt === undefined &&
      this.settings.longReminder &&
      active >= this.nextLong
    ) {
      this.nextLong = active + twoHours;
      this.reminder ??= "long";
    }
    if (
      this.quietSince !== undefined &&
      now - this.quietSince >= this.settings.quietMinutes * 60000 &&
      this.reminder !== "call"
    )
      this.reminder = "silence";
    return {
      elapsed: Math.floor(active / 1000),
      paused: this.pausedAt !== undefined,
      speechUnavailable:
        this.hasAudio &&
        this.settings.silence &&
        this.pausedAt === undefined &&
        this.lastSample === undefined &&
        now - this.waitingForAudio >= 5000,
      reminder: this.reminder,
      remaining:
        this.deadline === undefined
          ? undefined
          : Math.max(0, Math.ceil((this.deadline - now) / 1000)),
    };
  }
}
