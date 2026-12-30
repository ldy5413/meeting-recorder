import type { AmbientCandidate } from "./ambient";

export type CandidateSignal = "call" | "speech";

export class AmbientCandidateTracker {
  private current?: AmbientCandidate;

  get candidate() {
    return this.current;
  }

  restore(candidate?: AmbientCandidate) {
    this.current = candidate;
  }

  callStarted(at: string) {
    if (this.current?.status === "candidate") {
      this.current.signals = Array.from(
        new Set([...this.current.signals, "call"]),
      );
      return this.current;
    }
    this.current = {
      id: crypto.randomUUID(),
      sessionId: "",
      startedAt: at,
      endedAt: null,
      status: "candidate",
      signals: ["call"],
      confirmedAt: null,
      meetingId: null,
      bufferStart: null,
      bufferEnd: null,
    };
    return this.current;
  }

  speech(at: string) {
    if (!this.current || this.current.status !== "candidate") return;
    this.current.signals = Array.from(
      new Set([...this.current.signals, "speech"]),
    );
    if (!this.current.endedAt) this.current.endedAt = at;
  }

  callEnded(at: string) {
    if (!this.current || this.current.status !== "candidate") return;
    this.current.endedAt = at;
    this.current.status = "ended";
  }

  interrupted(at: string) {
    if (!this.current || !["candidate", "ended"].includes(this.current.status))
      return;
    if (this.current.status === "candidate") this.current.endedAt = at;
    this.current.status = "interrupted";
  }

  ignore(at: string) {
    if (!this.current || !["candidate", "ended"].includes(this.current.status))
      return;
    this.current.endedAt ??= at;
    this.current.status = "ignored";
  }

  confirm(at: string, bufferStart: string, meetingId: string, bufferEnd = at) {
    if (!this.current || !["candidate", "ended"].includes(this.current.status))
      return;
    this.current.confirmedAt = at;
    this.current.bufferStart = bufferStart;
    this.current.bufferEnd = bufferEnd;
    this.current.meetingId = meetingId;
    this.current.status = "confirmed";
  }

  promote() {
    if (this.current?.status === "confirmed") this.current.status = "promoted";
    return this.current;
  }
}
