import { z } from "zod";

export const AmbientWindowRuleSchema = z.object({
  process: z.string().trim().min(1).max(200).optional(),
  title: z.string().trim().min(1).max(300).optional(),
});
export type AmbientWindowRule = z.infer<typeof AmbientWindowRuleSchema>;

export const AmbientRegionSchema = z.object({
  displayId: z.string().min(1).max(300),
  x: z.number().finite().min(0).max(1),
  y: z.number().finite().min(0).max(1),
  width: z.number().finite().positive().max(1),
  height: z.number().finite().positive().max(1),
});
export type AmbientRegion = z.infer<typeof AmbientRegionSchema>;

export const AmbientSettingsSchema = z.object({
  enabled: z.boolean().default(false),
  consent: z.boolean().default(false),
  retentionDays: z.number().int().min(1).max(90).default(7),
  screenshotIntervalSeconds: z.number().int().min(30).max(3600).default(120),
  storageDirectory: z.string().max(1000).default(""),
  workdays: z
    .array(z.number().int().min(0).max(6))
    .max(7)
    .default([1, 2, 3, 4, 5]),
  workStart: z
    .string()
    .regex(/^([01]\d|2[0-3]):[0-5]\d$/)
    .default("09:00"),
  workEnd: z
    .string()
    .regex(/^([01]\d|2[0-3]):[0-5]\d$/)
    .default("18:00"),
  excludedWindows: z.array(AmbientWindowRuleSchema).max(100).default([]),
  redactedRegions: z.array(AmbientRegionSchema).max(100).default([]),
  captureWindowTitles: z.boolean().default(false),
  shareEventTitles: z.boolean().default(false),
  shareEventTranscripts: z.boolean().default(false),
  shareTranscripts: z.boolean().default(false),
  dailySummaryEnabled: z.boolean().default(false),
  dailySummaryTime: z
    .string()
    .regex(/^([01]\d|2[0-3]):[0-5]\d$/)
    .default("18:00"),
  transcriptionEnabled: z.boolean().default(false),
  transcriptionLanguage: z.enum(["zh", "en"]).default("zh"),
  transcriptionProvider: z.enum(["auto", "cpu"]).default("auto"),
  // Opt-in is specific to this destination. Older settings stay local.
  remoteAsrUrl: z.string().url().optional(),
});
export type AmbientSettings = z.infer<typeof AmbientSettingsSchema>;

export const ambientDefaults: AmbientSettings = AmbientSettingsSchema.parse({});

export type AmbientCaptureStatus =
  | "off"
  | "starting"
  | "recording"
  | "paused"
  | "idle"
  | "locked"
  | "excluded"
  | "stopping"
  | "error";

export interface AmbientState {
  sessionId: string | null;
  status: AmbientCaptureStatus;
  startedAt: string | null;
  pausedAt: string | null;
  meetingActive?: boolean;
  resumeAfterMeeting?: boolean;
  activeWindow?: { process: string; title: string };
  lastError?: string;
}

export interface AmbientSummary {
  sessionId: string | null;
  audioClipCount: number;
  screenshotCount: number;
  transcriptCount: number;
  totalBytes: number;
  lastAudioAt: string | null;
  lastScreenshotAt: string | null;
}

export type AmbientTranscriptStatus =
  "queued" | "running" | "complete" | "failed" | "cancelled";

export interface AmbientTranscript {
  id: string;
  clipId: string;
  sessionId: string;
  startedAt: string;
  endedAt: string;
  language: "zh" | "en";
  provider: "cpu" | "gpu" | "remote";
  remoteUrl?: string;
  protocol?: "openai" | "jobs";
  status: AmbientTranscriptStatus;
  segments: Array<{
    id: string;
    start: number;
    end: number;
    speaker: string;
    text: string;
    needsReview?: boolean;
  }>;
  text: string;
  model: string;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

export type AmbientCandidateStatus =
  "candidate" | "ended" | "ignored" | "interrupted" | "confirmed" | "promoted";

export interface AmbientCandidate {
  id: string;
  sessionId: string;
  startedAt: string;
  endedAt: string | null;
  status: AmbientCandidateStatus;
  signals: string[];
  confirmedAt: string | null;
  meetingId: string | null;
  bufferStart: string | null;
  bufferEnd: string | null;
}

// RIFF has a 32-bit size field. Mono 48 kHz PCM16 uses 96 bytes per millisecond.
export const maxAmbientRangeMs = Math.floor((0xffffffff - 36) / 96);

export interface AmbientRangePreview {
  clips: Pick<
    AmbientClip,
    "id" | "sessionId" | "file" | "startedAt" | "endedAt"
  >[];
  frames: AmbientFrame[];
  missing: number;
  gaps: [string, string][];
  revision: string;
}

export interface AmbientPromotion {
  candidateId?: string;
  sessionId?: string;
  bufferStart: string;
  bufferEnd: string;
  clips: Array<{
    id: string;
    sessionId?: string;
    file: string;
    startedAt: string;
    endedAt: string;
    offsetSeconds: number;
  }>;
  frames: Array<{
    id: string;
    sessionId?: string;
    file: string;
    capturedAt: string;
    offsetSeconds: number;
  }>;
}

export interface AmbientTimelineBlock {
  id: string;
  kind: "audio" | "screenshot" | "event" | "candidate" | "meeting";
  startedAt: string;
  endedAt: string | null;
  title: string;
  detail: string;
  audio?: AmbientClip;
  transcript?: AmbientTranscript;
  frame?: AmbientFrame;
  event?: AmbientEvent;
  candidate?: AmbientCandidate;
  meetingId?: string;
}

export interface AmbientTimelineData {
  date: string;
  overview: {
    workSeconds: number;
    capturedSeconds: number;
    audioClipCount: number;
    screenshotCount: number;
    meetingCount: number;
    bytes: number;
    pausedSeconds: number;
    excludedSeconds: number;
  };
  blocks: AmbientTimelineBlock[];
  events?: import("./ambient-events").ActivityEvent[];
  summary?: AmbientDailySummary;
}

export interface AmbientDailySummary {
  id: string;
  date: string;
  createdAt: string;
  source: {
    clipCount: number;
    frameCount: number;
    meetingIds: string[];
    transcriptCount?: number;
    revision?: string;
  };
  content: {
    overview: string;
    timeline: string[];
    accomplishments: string[];
    todos: string[];
    blockers: string[];
    meetings: string[];
    limitations: string[];
  };
}

export interface AmbientSession {
  id: string;
  startedAt: string;
  endedAt: string | null;
  status: "active" | "complete" | "interrupted";
  settings: AmbientSettings;
}

export interface AmbientClip {
  id: string;
  sessionId: string;
  file: string;
  startedAt: string;
  endedAt: string;
  bytes: number;
  sequence: number;
  vad: "speech" | "silence" | "unknown";
  retained: boolean;
  activity?: {
    app?: string;
    title?: string;
    idleSeconds: number;
    call: boolean;
  };
}

export interface AmbientFrame {
  id: string;
  sessionId: string;
  displayId: string;
  displayName: string;
  file: string;
  capturedAt: string;
  width: number;
  height: number;
  excluded: boolean;
  changed?: boolean;
}

export interface AmbientEvent {
  id: string;
  sessionId: string;
  at: string;
  kind:
    "pause" | "idle" | "locked" | "resume" | "excluded" | "included" | "error";
  detail?: string;
}

export function matchesAmbientWindow(
  active: { process: string; title: string },
  rules: AmbientWindowRule[],
) {
  const normalize = (value: string) => value.trim().toLocaleLowerCase();
  const process = normalize(active.process);
  const title = normalize(active.title);
  return rules.some(
    (rule) =>
      (!rule.process || process.includes(normalize(rule.process))) &&
      (!rule.title || title.includes(normalize(rule.title))),
  );
}

export function shouldRunAmbientSchedule(
  now: Date,
  settings: Pick<AmbientSettings, "workdays" | "workStart" | "workEnd">,
) {
  return ambientShift(now, settings) !== null;
}

export function ambientShift(
  now: Date,
  settings: Pick<AmbientSettings, "workdays" | "workStart" | "workEnd">,
) {
  const minutes = now.getHours() * 60 + now.getMinutes();
  const parse = (value: string) => {
    const [hours, mins] = value.split(":").map(Number);
    return hours * 60 + mins;
  };
  const start = parse(settings.workStart);
  const end = parse(settings.workEnd);
  const day = new Date(now);
  if (start > end && minutes < end) day.setDate(day.getDate() - 1);
  else if (minutes < start || (start <= end && minutes >= end)) return null;
  if (!settings.workdays.includes(day.getDay())) return null;
  return `${day.toLocaleDateString("sv-SE")}/${settings.workStart}/${settings.workEnd}`;
}

export function captureMode(
  manual: boolean,
  locked: boolean,
  excluded: boolean,
  idleSeconds: number,
  call: boolean,
) {
  if (manual) return "paused";
  if (locked) return "locked";
  if (excluded) return "excluded";
  if (idleSeconds >= 300 && !call) return "idle";
  return "recording";
}

export function cleanupBefore(now: Date, retentionDays: number) {
  return new Date(now.getTime() - retentionDays * 24 * 60 * 60 * 1000);
}
