import { DatabaseSync } from "node:sqlite";
import { searchTranscript } from "./ask-search";
import { Conversations } from "./conversations";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import { builtinTemplates, contextOf } from "../shared/analysis";
import { frameEvidenceText } from "../shared/visual";
import { projectMemory, meetingDate } from "../shared/project-memory";
import type { MemoryEdit } from "../shared/types";
import { isAnonymousSpeakerLabel } from "../shared/speakers";
import type {
  AmbientCandidate,
  AmbientClip,
  AmbientDailySummary,
  AmbientEvent,
  AmbientFrame,
  AmbientSession,
  AmbientSettings,
  AmbientTranscript,
  AmbientTimelineData,
  AmbientTimelineBlock,
} from "../shared/ambient";
import type {
  AnalysisTemplate,
  MeetingContext,
  AnalysisSnapshot,
  Settings,
} from "../shared/types";
import {
  SegmentSchema,
  type Meeting,
  type AskTurn,
  type Project,
  type Job,
  type RecordItem,
  type Claim,
  type Evidence,
  type VisualFrame,
  type VisualParameter,
  type JobView,
} from "../shared/types";
function calendarDate(value: string) {
  const d = new Date(value);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export function localDayBounds(date: string) {
  const start = new Date(`${date}T00:00:00`);
  if (Number.isNaN(start.getTime())) throw new Error("日期无效");
  const end = new Date(start);
  end.setDate(end.getDate() + 1);
  return [start.toISOString(), end.toISOString()] as const;
}

export function checkEvidence(
  evidence: Evidence[],
  segments: Iterable<{ id: string; text: string }>,
  frames: Iterable<{
    id: string;
    text: string;
    parameters?: VisualParameter[];
  }> = [],
) {
  const byId = new Map(Array.from(segments, (s) => [s.id, s.text]));
  const byFrame = new Map(
    Array.from(frames, (f) => [f.id, frameEvidenceText(f)]),
  );
  for (const e of evidence)
    if (
      !(e.frameId ? byFrame.get(e.frameId) : byId.get(e.segmentId!))?.includes(
        e.quote,
      )
    )
      throw new Error("模型引用不存在或引文与原文不一致");
}
export class Store {
  db: DatabaseSync;
  readonly conversations: Conversations;
  constructor(
    public path: string,
    private preferences: () => Pick<
      Settings,
      "defaultReportLanguage"
    > = () => ({}),
  ) {
    mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db
      .exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
   CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS projects(id TEXT PRIMARY KEY,data TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS meetings(id TEXT PRIMARY KEY,data TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY,data TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS records(id TEXT PRIMARY KEY,data TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS ambient_sessions(id TEXT PRIMARY KEY,data TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS ambient_candidates(id TEXT PRIMARY KEY,data TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS ambient_daily_summaries(id TEXT PRIMARY KEY,data TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS ambient_event_summaries(date TEXT PRIMARY KEY,data TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS ambient_clips(id TEXT PRIMARY KEY,data TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS ambient_frames(id TEXT PRIMARY KEY,data TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS ambient_events(id TEXT PRIMARY KEY,data TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS ambient_transcripts(id TEXT PRIMARY KEY,data TEXT NOT NULL);
   CREATE INDEX IF NOT EXISTS ambient_events_session_time ON ambient_events(json_extract(data, '$.sessionId'),json_extract(data, '$.at'));
   CREATE INDEX IF NOT EXISTS ambient_clips_session ON ambient_clips(json_extract(data, '$.sessionId'),json_extract(data, '$.file'));
   CREATE INDEX IF NOT EXISTS ambient_frames_session ON ambient_frames(json_extract(data, '$.sessionId'),json_extract(data, '$.file'));
   CREATE INDEX IF NOT EXISTS ambient_transcripts_session ON ambient_transcripts(json_extract(data, '$.sessionId'));
   CREATE INDEX IF NOT EXISTS ambient_clips_started_at ON ambient_clips(json_extract(data, '$.startedAt'));
   CREATE INDEX IF NOT EXISTS ambient_frames_captured_at ON ambient_frames(json_extract(data, '$.capturedAt'));
   CREATE INDEX IF NOT EXISTS ambient_events_at ON ambient_events(json_extract(data, '$.at'));
   CREATE INDEX IF NOT EXISTS ambient_candidates_started_at ON ambient_candidates(json_extract(data, '$.startedAt'));
   CREATE INDEX IF NOT EXISTS ambient_summaries_date ON ambient_daily_summaries(json_extract(data, '$.date'));
   CREATE INDEX IF NOT EXISTS ambient_transcripts_started_at ON ambient_transcripts(json_extract(data, '$.startedAt'));
   CREATE INDEX IF NOT EXISTS ambient_transcripts_clip_id ON ambient_transcripts(json_extract(data, '$.clipId'));
   CREATE INDEX IF NOT EXISTS meetings_occurred_at ON meetings(coalesce(json_extract(data, '$.occurredAt'), json_extract(data, '$.created')));
   CREATE TABLE IF NOT EXISTS versions(meeting_id TEXT,version INTEGER,data TEXT NOT NULL,raw TEXT,PRIMARY KEY(meeting_id,version));
   CREATE TABLE IF NOT EXISTS accepted(key TEXT PRIMARY KEY);
   CREATE VIRTUAL TABLE IF NOT EXISTS segments_fts USING fts5(id UNINDEXED,meeting_id UNINDEXED,text,tokenize='trigram');`);
    this.db
      .prepare("INSERT OR IGNORE INTO meta VALUES (?,?)")
      .run("schema", "1");
    this.conversations = new Conversations(this.db);
  }
  all<T>(table: "meetings" | "projects" | "jobs" | "records"): T[] {
    return this.db
      .prepare(`SELECT data FROM ${table}`)
      .all()
      .map((r) => JSON.parse(r.data as string));
  }
  // Both SQLite counters are local to a connection and reset on restore.
  private readonly connectionId = randomUUID();
  revision() {
    const { local, external } = this.db
      .prepare(
        "SELECT total_changes() AS local, data_version AS external FROM pragma_data_version",
      )
      .get()!;
    return `${this.connectionId}:${local}:${external}`;
  }
  /** Meetings without raw model output, which the renderer requests on demand. */
  meetingViews(): Meeting[] {
    const meetings = this.all<Meeting>("meetings");
    for (const m of meetings) for (const a of m.analyses) delete a.raw;
    return meetings;
  }
  /** Jobs without the payloads that only resuming or auditing a job needs. */
  jobViews(): JobView[] {
    return this.all<Job>("jobs").map(
      ({ snapshot, checkpoint, visualSnapshot, ...job }) => job,
    );
  }
  get<T>(table: "meetings" | "projects" | "jobs" | "records", id: string): T {
    const r = this.db.prepare(`SELECT data FROM ${table} WHERE id=?`).get(id);
    if (!r) throw new Error("记录不存在");
    return JSON.parse(r.data as string);
  }
  put(
    table: "meetings" | "projects" | "jobs" | "records",
    value: { id: string },
  ) {
    this.db
      .prepare(
        `INSERT INTO ${table}(id,data) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data`,
      )
      .run(value.id, JSON.stringify(value));
  }
  private ambientAll<T>(
    table:
      | "ambient_sessions"
      | "ambient_candidates"
      | "ambient_daily_summaries"
      | "ambient_clips"
      | "ambient_frames"
      | "ambient_events"
      | "ambient_transcripts",
    sessionId?: string,
    file?: string,
  ) {
    const where = sessionId
      ? ` WHERE json_extract(data,'$.sessionId')=?${file ? " AND json_extract(data,'$.file')=?" : ""} ORDER BY rowid`
      : "";
    return this.db
      .prepare(`SELECT data FROM ${table}${where}`)
      .all(...(sessionId ? (file ? [sessionId, file] : [sessionId]) : []))
      .map((r) => JSON.parse(r.data as string) as T);
  }
  private ambientOnDate<T>(
    table:
      | "ambient_candidates"
      | "ambient_daily_summaries"
      | "ambient_clips"
      | "ambient_frames"
      | "ambient_events"
      | "ambient_transcripts",
    field: "startedAt" | "date" | "capturedAt" | "at",
    date: string,
  ) {
    if (field === "date")
      return this.db
        .prepare(
          `SELECT data FROM ${table} WHERE json_extract(data, '$.date')=?`,
        )
        .all(date)
        .map((r) => JSON.parse(r.data as string) as T);
    const [start, end] = localDayBounds(date);
    return this.db
      .prepare(
        `SELECT data FROM ${table} WHERE json_extract(data, '$.${field}')>=? AND json_extract(data, '$.${field}')<?`,
      )
      .all(start, end)
      .map((r) => JSON.parse(r.data as string) as T);
  }
  private queryMeetingsOnDate(date: string) {
    const [start, end] = localDayBounds(date);
    return this.db
      .prepare(
        `SELECT data FROM meetings WHERE coalesce(json_extract(data, '$.occurredAt'), json_extract(data, '$.created'))>=? AND coalesce(json_extract(data, '$.occurredAt'), json_extract(data, '$.created'))<?`,
      )
      .all(start, end)
      .map((row) => JSON.parse(row.data as string) as Meeting)
      .filter((meeting) => !meeting.deletedAt);
  }
  private ambientPut(
    table:
      | "ambient_sessions"
      | "ambient_candidates"
      | "ambient_daily_summaries"
      | "ambient_clips"
      | "ambient_frames"
      | "ambient_events"
      | "ambient_transcripts",
    value: { id: string },
  ) {
    this.db
      .prepare(
        `INSERT INTO ${table}(id,data) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data`,
      )
      .run(value.id, JSON.stringify(value));
  }
  ambientSession(id: string) {
    const row = this.db
      .prepare("SELECT data FROM ambient_sessions WHERE id=?")
      .get(id);
    if (!row) throw new Error("全天记录会话不存在");
    return JSON.parse(row.data as string) as AmbientSession;
  }
  activeAmbientSession() {
    return this.ambientAll<AmbientSession>("ambient_sessions").find(
      (session) => session.status === "active",
    );
  }
  putAmbientCandidate(candidate: AmbientCandidate) {
    this.ambientPut("ambient_candidates", candidate);
  }
  ambientCandidate(id: string) {
    const row = this.db
      .prepare("SELECT data FROM ambient_candidates WHERE id=?")
      .get(id);
    if (!row) throw new Error("会议候选不存在");
    return JSON.parse(row.data as string) as AmbientCandidate;
  }
  ambientCandidates(sessionId?: string) {
    return this.ambientAll<AmbientCandidate>("ambient_candidates").filter(
      (candidate) => !sessionId || candidate.sessionId === sessionId,
    );
  }
  ambientEventSummaries(
    date: string,
  ): Record<string, { title: string; text: string }> {
    const row = this.db
      .prepare("SELECT data FROM ambient_event_summaries WHERE date=?")
      .get(date);
    return row ? JSON.parse(row.data as string) : {};
  }
  putAmbientEventSummaries(
    date: string,
    summaries: Record<string, { title: string; text: string }>,
  ) {
    this.db
      .prepare("INSERT OR REPLACE INTO ambient_event_summaries VALUES (?,?)")
      .run(date, JSON.stringify(summaries));
  }
  putAmbientDailySummary(summary: AmbientDailySummary) {
    this.ambientPut("ambient_daily_summaries", summary);
  }
  putAmbientTranscript(transcript: AmbientTranscript) {
    this.ambientPut("ambient_transcripts", transcript);
  }
  ambientTranscriptForClip(clipId: string) {
    const row = this.db
      .prepare(
        "SELECT data FROM ambient_transcripts WHERE json_extract(data,'$.clipId')=?",
      )
      .get(clipId);
    return row
      ? (JSON.parse(row.data as string) as AmbientTranscript)
      : undefined;
  }
  ambientTranscripts(sessionId?: string, status?: AmbientTranscript["status"]) {
    return this.ambientAll<AmbientTranscript>(
      "ambient_transcripts",
      sessionId,
    ).filter((transcript) => !status || transcript.status === status);
  }
  ambientTranscriptsOnDate(date: string) {
    return this.ambientOnDate<AmbientTranscript>(
      "ambient_transcripts",
      "startedAt",
      date,
    );
  }
  ambientDailySummary(date: string) {
    return this.ambientOnDate<AmbientDailySummary>(
      "ambient_daily_summaries",
      "date",
      date,
    )[0];
  }
  ambientTimeline(date: string, now = Date.now()): AmbientTimelineData {
    const [start, end] = localDayBounds(date);
    const clips = this.ambientClipsOnDate(date);
    // One ambient recorder produces sequential clips. Only the last prior clip can straddle midnight.
    const priorClip = this.db
      .prepare(
        `SELECT data FROM ambient_clips WHERE json_extract(data,'$.startedAt')<? ORDER BY json_extract(data,'$.startedAt') DESC LIMIT 1`,
      )
      .get(start);
    if (priorClip) {
      const clip = JSON.parse(priorClip.data as string) as AmbientClip;
      if (clip.endedAt > start) clips.unshift({ ...clip, startedAt: start });
    }
    for (const clip of clips) if (clip.endedAt > end) clip.endedAt = end;
    const frames = this.ambientFramesOnDate(date);
    const events = this.ambientEventsOnDate(date);
    const candidates = this.ambientCandidatesOnDate(date);
    const transcripts = new Map(
      this.ambientTranscriptsOnDate(date).map((t) => [t.clipId, t]),
    );
    const meetings = this.meetingsOnDate(date);
    // Carry open pauses across midnight, but never across sessions or sleep.
    const until = new Map<string, string>();
    for (const row of this.db
      .prepare(
        `SELECT id, data FROM ambient_sessions WHERE json_extract(data,'$.startedAt')<? AND coalesce(json_extract(data,'$.endedAt'),?)>?`,
      )
      .all(end, new Date(now).toISOString(), start)) {
      const session = JSON.parse(row.data as string) as AmbientSession;
      const boundary = session.endedAt ?? new Date(now).toISOString();
      until.set(session.id, boundary < end ? boundary : end);
      if (session.startedAt >= start) continue;
      const prior = this.db
        .prepare(
          `SELECT data FROM ambient_events WHERE json_extract(data,'$.sessionId')=? AND json_extract(data,'$.at')<? AND json_extract(data,'$.kind')!='error' ORDER BY json_extract(data,'$.at') DESC LIMIT 1`,
        )
        .get(session.id, start);
      if (prior) {
        const last = JSON.parse(prior.data as string) as AmbientEvent;
        if (last.kind !== "resume" && last.kind !== "included")
          events.unshift({ ...last, at: start });
      }
    }
    const eventEnds = new Map<string, string>();
    for (const event of [...events].reverse()) {
      if (event.kind === "error") continue;
      const stop = until.get(event.sessionId);
      if (stop && event.kind !== "resume" && event.kind !== "included")
        eventEnds.set(event.id, stop);
      until.set(event.sessionId, event.at);
    }
    const order = (kind: AmbientTimelineBlock["kind"]) =>
      kind === "event" ? 0 : kind === "meeting" || kind === "candidate" ? 1 : 2;
    const blocks: AmbientTimelineBlock[] = [
      ...clips.map((audio) => ({
        id: audio.id,
        kind: "audio" as const,
        startedAt: audio.startedAt,
        endedAt: audio.endedAt,
        title: "音频片段",
        detail: `${audio.vad} · ${audio.bytes} bytes`,
        audio,
        transcript: transcripts.get(audio.id),
      })),
      ...frames.map((frame) => ({
        id: frame.id,
        kind: "screenshot" as const,
        startedAt: frame.capturedAt,
        endedAt: null,
        title: frame.displayName,
        detail: `${frame.width}×${frame.height}`,
        frame,
      })),
      ...events.map((event) => ({
        id: event.id,
        kind: "event" as const,
        startedAt: event.at,
        endedAt: eventEnds.get(event.id) ?? null,
        title: event.kind,
        detail: event.detail ?? "",
        event,
      })),
      ...candidates.map((candidate) => ({
        id: candidate.id,
        kind: "candidate" as const,
        startedAt: candidate.startedAt,
        endedAt: candidate.status === "candidate" ? null : candidate.endedAt,
        title: "会议候选",
        detail: candidate.signals.join(", "),
        candidate,
        ...(candidate.meetingId ? { meetingId: candidate.meetingId } : {}),
      })),
      ...meetings
        .filter((meeting) => meeting.ambientSource)
        .map((meeting) => ({
          id: meeting.id,
          kind: "meeting" as const,
          startedAt:
            meeting.ambientSource!.bufferStart < start
              ? start
              : meeting.ambientSource!.bufferStart,
          endedAt: meeting.ambientSource!.bufferEnd,
          title: meeting.title,
          detail: "已提升为会议",
          meetingId: meeting.id,
        })),
    ].sort(
      (a, b) =>
        a.startedAt.localeCompare(b.startedAt) || order(a.kind) - order(b.kind),
    );
    const intervalSeconds = (start: string, end: string | null) =>
      end ? Math.max(0, (Date.parse(end) - Date.parse(start)) / 1000) : 0;
    const pauseSeconds = (excludedOnly: boolean) =>
      events.reduce(
        (total, event) =>
          excludedOnly && event.kind !== "excluded"
            ? total
            : total +
              intervalSeconds(event.at, eventEnds.get(event.id) ?? null),
        0,
      );
    return {
      date,
      overview: {
        workSeconds: clips
          .filter(
            (c) =>
              c.activity && (c.activity.call || c.activity.idleSeconds < 60),
          )
          .reduce(
            (total, clip) =>
              total + intervalSeconds(clip.startedAt, clip.endedAt),
            0,
          ),
        capturedSeconds: clips.reduce(
          (total, clip) =>
            total + intervalSeconds(clip.startedAt, clip.endedAt),
          0,
        ),
        audioClipCount: clips.length,
        screenshotCount: frames.length,
        meetingCount: meetings.filter((meeting) => meeting.ambientSource)
          .length,
        bytes: clips.reduce((total, clip) => total + clip.bytes, 0),
        pausedSeconds: pauseSeconds(false),
        excludedSeconds: pauseSeconds(true),
      },
      blocks,
      summary: this.ambientDailySummary(date),
    };
  }
  createAmbientSession(settings: AmbientSettings) {
    const session: AmbientSession = {
      id: randomUUID(),
      startedAt: new Date().toISOString(),
      endedAt: null,
      status: "active",
      settings,
    };
    this.ambientPut("ambient_sessions", session);
    return session;
  }
  finishAmbientSession(id: string, interrupted = false) {
    const session = this.ambientSession(id);
    session.endedAt = new Date().toISOString();
    session.status = interrupted ? "interrupted" : "complete";
    this.ambientPut("ambient_sessions", session);
    return session;
  }
  putAmbientClip(clip: AmbientClip) {
    this.ambientPut("ambient_clips", clip);
  }
  updateAmbientClipVad(id: string, vad: AmbientClip["vad"]) {
    const row = this.db
      .prepare("SELECT data FROM ambient_clips WHERE id=?")
      .get(id);
    if (!row) return undefined;
    const clip = JSON.parse(row.data as string) as AmbientClip;
    clip.vad = vad;
    this.ambientPut("ambient_clips", clip);
    return clip;
  }
  ambientClips(sessionId?: string, file?: string) {
    return this.ambientAll<AmbientClip>("ambient_clips", sessionId, file);
  }
  ambientMediaBetween(start: string, end: string) {
    const clips = this.db
      .prepare(
        `SELECT data FROM ambient_clips WHERE json_extract(data, '$.startedAt') < ? AND json_extract(data, '$.endedAt') > ? ORDER BY json_extract(data, '$.startedAt')`,
      )
      .all(end, start)
      .map((row) => JSON.parse(row.data as string) as AmbientClip);
    const frames = this.db
      .prepare(
        `SELECT data FROM ambient_frames WHERE json_extract(data, '$.capturedAt') >= ? AND json_extract(data, '$.capturedAt') < ? ORDER BY json_extract(data, '$.capturedAt'), id`,
      )
      .all(start, end)
      .map((row) => JSON.parse(row.data as string) as AmbientFrame)
      .filter((frame) => !frame.excluded);
    return { clips, frames };
  }
  ambientClipsOnDate(date: string) {
    return this.ambientOnDate<AmbientClip>("ambient_clips", "startedAt", date);
  }
  putAmbientFrame(frame: AmbientFrame) {
    this.ambientPut("ambient_frames", frame);
  }
  ambientFrames(sessionId?: string, file?: string) {
    return this.ambientAll<AmbientFrame>("ambient_frames", sessionId, file);
  }
  ambientFramesOnDate(date: string) {
    return this.ambientOnDate<AmbientFrame>(
      "ambient_frames",
      "capturedAt",
      date,
    );
  }
  putAmbientEvent(event: AmbientEvent) {
    this.ambientPut("ambient_events", event);
  }
  ambientEvents(sessionId?: string) {
    return this.ambientAll<AmbientEvent>("ambient_events").filter(
      (event) => !sessionId || event.sessionId === sessionId,
    );
  }
  ambientEventsOnDate(date: string) {
    return this.ambientOnDate<AmbientEvent>("ambient_events", "at", date);
  }
  ambientCandidatesOnDate(date: string) {
    return this.ambientOnDate<AmbientCandidate>(
      "ambient_candidates",
      "startedAt",
      date,
    );
  }
  meetingsOnDate(date: string) {
    return this.queryMeetingsOnDate(date);
  }
  transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  createProject(name: string) {
    const p = {
      id: randomUUID(),
      name,
      context: contextOf({
        reportLanguage: this.preferences().defaultReportLanguage ?? "auto",
      }),
    };
    this.put("projects", p);
    return p;
  }
  createMeeting(title: string, projectId: string | null, occurredAt?: string) {
    if (projectId) this.get<Project>("projects", projectId);
    const m: Meeting = {
      id: randomUUID(),
      title,
      projectId,
      created: new Date().toISOString(),
      occurredAt: occurredAt ?? new Date().toISOString(),
      status: "empty",
      audio: null,
      sampleRate: 48000,
      version: 0,
      segments: [],
      speakers: {},
      analyses: [],
      context: contextOf(
        projectId
          ? this.get<Project>("projects", projectId).context
          : {
              reportLanguage:
                this.preferences().defaultReportLanguage ?? "auto",
            },
      ),
    };
    this.put("meetings", m);
    return m;
  }
  templates(): AnalysisTemplate[] {
    const row = this.db
      .prepare("SELECT value FROM meta WHERE key='analysisTemplates'")
      .get();
    return [
      ...builtinTemplates,
      ...(row ? JSON.parse(row.value as string) : []),
    ];
  }
  activeMeeting(id: string) {
    const meeting = this.get<Meeting>("meetings", id);
    if (meeting.deletedAt) throw new Error("会议已删除，请先从最近删除中恢复");
    return meeting;
  }
  deleteMeeting(id: string) {
    const meeting = this.get<Meeting>("meetings", id);
    if (
      meeting.status === "recording" ||
      ["recording", "finalizing"].includes(meeting.capture?.status ?? "") ||
      this.all<Job>("jobs").some(
        (job) =>
          job.meetingId === id && ["queued", "running"].includes(job.status),
      )
    )
      throw new Error("请先结束此会议的录制和后台任务，再删除会议");
    meeting.deletedAt ??= new Date().toISOString();
    // Keep source versions and media addressable by confirmed project records.
    this.put("meetings", meeting);
    return meeting;
  }
  restoreMeeting(id: string) {
    const meeting = this.get<Meeting>("meetings", id);
    delete meeting.deletedAt;
    this.put("meetings", meeting);
    return meeting;
  }
  saveTemplate(name: string, requirements: string, id?: string) {
    const templates = this.templates().filter((t) => !t.builtin);
    if (id && !templates.some((t) => t.id === id))
      throw new Error("自定义模板不存在");
    const template = { id: id ?? randomUUID(), name, requirements };
    this.db
      .prepare("INSERT OR REPLACE INTO meta VALUES (?,?)")
      .run(
        "analysisTemplates",
        JSON.stringify([...templates.filter((t) => t.id !== id), template]),
      );
    return template;
  }
  deleteTemplate(id: string) {
    if (!this.templates().some((t) => t.id === id && !t.builtin))
      throw new Error("自定义模板不存在");
    this.db
      .prepare("INSERT OR REPLACE INTO meta VALUES (?,?)")
      .run(
        "analysisTemplates",
        JSON.stringify(
          this.templates().filter((t) => !t.builtin && t.id !== id),
        ),
      );
  }
  configure(
    table: "meetings" | "projects",
    id: string,
    context: MeetingContext,
  ) {
    if (table === "meetings") this.activeMeeting(id);
    if (!this.templates().some((t) => t.id === context.templateId))
      throw new Error("模板已删除，请重新选择");
    const value = this.get<Meeting | Project>(table, id);
    value.context = contextOf(context);
    this.put(table, value);
    return value;
  }
  reloadDefaults(id: string) {
    const m = this.get<Meeting>("meetings", id);
    return this.configure(
      "meetings",
      id,
      contextOf(
        m.projectId
          ? this.get<Project>("projects", m.projectId).context
          : {
              reportLanguage:
                this.preferences().defaultReportLanguage ?? "auto",
            },
      ),
    );
  }
  private memory(projectId: string, before?: Meeting) {
    const projects = [this.get<Project>("projects", projectId)];
    const meetings = this.db
      .prepare(
        "SELECT data FROM meetings WHERE json_extract(data,'$.projectId')=?",
      )
      .all(projectId)
      .map((row) => JSON.parse(row.data as string) as Meeting)
      .filter(
        (m) =>
          !before ||
          (m.id !== before.id &&
            Date.parse(meetingDate(m)) <= Date.parse(meetingDate(before))),
      );
    return projectMemory(
      { projects, meetings, records: this.all<RecordItem>("records") },
      projectId,
    );
  }
  editMemory(projectId: string, itemId: string, edit: MemoryEdit) {
    const p = this.get<Project>("projects", projectId);
    const item = this.memory(projectId).find((i) => i.id === itemId);
    if (!item || ("dismiss" in edit && item.latest.key !== edit.dismiss))
      throw new Error("项目记忆已变化，请刷新后重试");
    p.memory ??= {};
    const settings = (p.memory[itemId] ??= {});
    if ("follow" in edit) settings.follow = edit.follow;
    if ("correction" in edit)
      settings.correction = edit.correction ?? undefined;
    if ("dismiss" in edit) settings.dismiss = edit.dismiss;
    this.put("projects", p);
  }
  private contextRecords(
    m: Meeting,
    budget: number,
  ): AnalysisSnapshot["records"] {
    if (!m.projectId) return [];
    const items = this.memory(m.projectId, m);
    // Only send compact, project-scoped hints. Never embed earlier analyses
    // or their evidence in each successive meeting snapshot.
    const records: AnalysisSnapshot["records"] = items.flatMap((i) =>
      i.verified
        ? [
            {
              ...i.verified,
              text: i.text,
              status: i.status,
              corrected: i.correction ? true : undefined,
              ...(!i.display.verified || i.correction
                ? {
                    verifiedText: i.verified.text,
                    verifiedStatus: i.verified.status,
                  }
                : {}),
              history: [],
              evidence: [],
            },
          ]
        : [],
    );
    // AI hints share at most a fifth of the remaining UTF-8 budget. Never
    // let a long backlog crowd out the current meeting or verified records.
    let remaining = Math.min(
      12000,
      (budget - Buffer.byteLength(JSON.stringify(records))) / 5,
    );
    for (const i of items.sort(
      (a, b) =>
        Number(b.follow) - Number(a.follow) ||
        Number(a.status !== "open") - Number(b.status !== "open"),
    )) {
      if (i.verified) continue;
      const hint: AnalysisSnapshot["records"][number] = {
        corrected: i.correction ? true : undefined,
        id: i.id,
        projectId: i.projectId,
        kind: i.kind,
        meetingId: i.latest.meetingId,
        text: i.text,
        owner: i.owner,
        due: i.due,
        status: i.status,
        version: 0,
        history: [],
        evidence: [],
      };
      const size = Buffer.byteLength(JSON.stringify(hint)) + 1;
      if (size > remaining) continue;
      records.push(hint);
      remaining -= size;
    }
    return records;
  }
  snapshot(m: Meeting, budget = 65536): AnalysisSnapshot {
    const context = contextOf(m.context);
    const template = this.templates().find((t) => t.id === context.templateId);
    if (!template) throw new Error("模板已删除，请重新选择");
    const base = { ...context, template, speakers: m.speakers };
    return structuredClone({
      ...base,
      records: this.contextRecords(
        m,
        budget - 4000 - Buffer.byteLength(JSON.stringify(base)),
      ),
    });
  }
  saveTranscript(
    id: string,
    version: number,
    segments: Meeting["segments"],
    speakers: Meeting["speakers"],
    raw?: string,
    analysisJob?: Job,
  ) {
    this.activeMeeting(id);
    z.array(SegmentSchema).parse(segments);
    if (new Set(segments.map((s) => s.id)).size !== segments.length)
      throw new Error("片段 ID 重复");
    const m = this.get<Meeting>("meetings", id);
    if (m.version !== version) throw new Error("转录已更新，请刷新后重试");
    // IDs are globally unique and immutable across human edits; old versions remain addressable.
    const foreign = new Set(
      this.all<Meeting>("meetings")
        .filter((x) => x.id !== id)
        .flatMap((x) => x.segments.map((s) => s.id)),
    );
    if (segments.some((s) => foreign.has(s.id)))
      throw new Error("片段 ID 与其他会议冲突");
    m.version++;
    const checkpoint = analysisJob && {
      ...analysisJob,
      version: m.version,
      remoteId: null,
      transcription: undefined,
    };
    this.transaction(() => {
      m.segments = segments;
      m.speakers = speakers;
      this.db
        .prepare("INSERT INTO versions VALUES (?,?,?,?)")
        .run(
          id,
          m.version,
          JSON.stringify({ segments, speakers }),
          raw ?? null,
        );
      this.db.prepare("DELETE FROM segments_fts WHERE meeting_id=?").run(id);
      const insert = this.db.prepare("INSERT INTO segments_fts VALUES (?,?,?)");
      for (const s of segments) insert.run(s.id, id, s.text);
      this.put("meetings", m);
      if (checkpoint) this.put("jobs", checkpoint);
    });
    // A failed commit must leave the running job on the previous version for retry.
    if (analysisJob) Object.assign(analysisJob, checkpoint);
    return m;
  }
  recoverAmbientSessions() {
    const interrupted = this.ambientAll<AmbientSession>(
      "ambient_sessions",
    ).filter((session) => session.status === "active");
    for (const session of interrupted) {
      session.status = "interrupted";
      session.endedAt = new Date().toISOString();
      this.ambientPut("ambient_sessions", session);
    }
    for (const candidate of this.ambientCandidates())
      if (candidate.status === "candidate") {
        candidate.status = "interrupted";
        candidate.endedAt ??= new Date().toISOString();
        this.ambientPut("ambient_candidates", candidate);
      }
    return interrupted;
  }
  recover() {
    this.conversations.recover();
    const interrupted: Job[] = [];
    for (const m of this.all<Meeting>("meetings"))
      if (m.status === "recording") {
        m.status = "interrupted";
        this.put("meetings", m);
      }
    for (const j of this.all<Job>("jobs"))
      if (j.status === "running" || j.status === "queued") {
        j.status = "failed";
        j.error = "程序中断；可以从已完成步骤重试";
        this.put("jobs", j);
        interrupted.push(j);
      }
    return interrupted;
  }
  accept(id: string, analysisId: string, index: number) {
    this.activeMeeting(id);
    return this.transaction(() => {
      const m = this.get<Meeting>("meetings", id),
        a = m.analyses.find((a) => a.id === analysisId),
        c = a?.claims[index];
      if (!a || !c || !["todo", "decision"].includes(c.kind) || !m.projectId)
        throw new Error("请先归入项目并选择待办或决策");
      if (a.version !== m.version) throw new Error("分析已过期，请重新生成");
      if (a.visual && a.visual.revision !== m.video?.revision)
        throw new Error("画面选择已改变，请重新分析");
      const records = this.all<RecordItem>("records");
      // Re-resolve the target even if a newer set of followed items now fills the budget.
      const target =
        c.targetId && a.recordVersions?.[c.targetId] === 0
          ? this.memory(m.projectId, m).find(
              (i) => i.id === c.targetId && !i.verified,
            )
          : undefined;
      const aiTarget: RecordItem | undefined = target
        ? {
            id: target.id,
            projectId: m.projectId,
            meetingId: m.id,
            kind: target.kind,
            status: "open",
            text: target.text,
            owner: target.owner,
            due: target.due,
            history: [],
            evidence: [],
            version: 0,
          }
        : undefined;
      if (aiTarget && records.some((r) => r.id === aiTarget.id))
        throw new Error("项目记录已被其他会议更新，请重新分析");
      validateClaims(
        [c],
        m.segments,
        aiTarget ? [...records, aiTarget] : records,
        m.speakers,
        a.visual?.frames,
      );
      const key = `${analysisId}:${index}`;
      if (this.db.prepare("SELECT key FROM accepted WHERE key=?").get(key))
        throw new Error("此建议已确认");
      let r: RecordItem;
      if (c.targetId) {
        r = aiTarget ?? this.get<RecordItem>("records", c.targetId);
        if (r.projectId !== m.projectId || r.kind !== c.kind)
          throw new Error("目标记录不属于此项目或类型不符");
        if (a.recordVersions && a.recordVersions[r.id] !== r.version)
          throw new Error("项目记录已被其他会议更新，请重新分析");
        if (c.change === "new") throw new Error("新增建议不能指向已有记录");
        if (c.change === "complete" && r.kind !== "todo")
          throw new Error("只有待办可以完成");
        r.text = c.text;
        r.owner = c.owner;
        r.due = c.due;
        r.status =
          c.change === "complete"
            ? "complete"
            : c.change === "replace"
              ? "replaced"
              : r.status;
        r.evidence = c.evidence;
        r.version++;
      } else {
        if (c.change !== "new") throw new Error("更新建议缺少目标记录");
        const duplicate = records.find(
          (r) =>
            r.projectId === m.projectId &&
            r.kind === c.kind &&
            r.text.replace(/\s/g, "") === c.text.replace(/\s/g, ""),
        );
        if (duplicate) throw new Error("已有相同记录，请重新分析生成更新建议");
        const item = this.memory(m.projectId).find((i) =>
          i.events.some((e) => e.key === key),
        );
        if (item?.verified || records.some((r) => r.id === item?.id))
          throw new Error("已有相同记录，请重新分析生成更新建议");
        r = {
          id: item?.id ?? randomUUID(),
          projectId: m.projectId,
          meetingId: id,
          kind: c.kind as "todo" | "decision",
          text: c.text,
          owner: c.owner,
          due: c.due,
          status: "open",
          evidence: c.evidence,
          version: 1,
          history: [],
        };
      }
      r.history.push({
        at: new Date().toISOString(),
        meetingId: id,
        change: c.change,
        evidence: c.evidence,
        text: c.text,
      });
      this.put("records", r);
      this.db.prepare("INSERT INTO accepted VALUES (?)").run(key);
      a.acceptedIndices = [...(a.acceptedIndices ?? []), index];
      this.put("meetings", m);
      return r;
    });
  }
  resolveEvidence(evidence: Evidence) {
    if (evidence.frameId) {
      for (const m of this.all<Meeting>("meetings")) {
        const frame = [
          ...(m.video?.frames ?? []),
          ...m.analyses.flatMap((a) => a.visual?.frames ?? []),
        ].find(
          (f) =>
            f.id === evidence.frameId &&
            frameEvidenceText(f).includes(evidence.quote),
        );
        if (frame) return { meetingId: m.id, frame };
      }
      throw new Error("画面引用不存在或与观察记录不一致");
    }
    for (const m of this.all<Meeting>("meetings")) {
      const current = m.segments.find(
        (s) => s.id === evidence.segmentId && s.text.includes(evidence.quote),
      );
      if (current)
        return { meetingId: m.id, version: m.version, segment: current };
    }
    for (const row of this.db
      .prepare(
        "SELECT meeting_id,version,data FROM versions ORDER BY version DESC",
      )
      .all()) {
      const data = JSON.parse(row.data as string);
      const segment = (data.segments as Meeting["segments"]).find(
        (s) => s.id === evidence.segmentId && s.text.includes(evidence.quote),
      );
      if (segment)
        return {
          meetingId: row.meeting_id as string,
          version: row.version as number,
          segment,
        };
    }
    throw new Error("引用与当前或历史转录均不匹配");
  }
  search(
    question: string,
    projectId: string | null,
    meetingId: string | null,
    from: string,
    to: string,
    full = false,
  ) {
    return this.retrieve(question, projectId, meetingId, from, to, full, [])
      .matches;
  }
  retrieve(
    question: string,
    projectId: string | null,
    meetingId: string | null,
    from: string,
    to: string,
    full: boolean,
    history: AskTurn[],
  ) {
    const rows = meetingId
      ? this.db.prepare("SELECT data FROM meetings WHERE id=?").all(meetingId)
      : projectId
        ? this.db
            .prepare(
              "SELECT data FROM meetings WHERE json_extract(data,'$.projectId')=?",
            )
            .all(projectId)
        : this.db.prepare("SELECT data FROM meetings").all();
    const meetings = rows
      .map((r): Meeting => JSON.parse(r.data as string))
      .filter(
        (m) =>
          !m.deletedAt &&
          (!projectId || m.projectId === projectId) &&
          (!from || calendarDate(m.occurredAt ?? m.created) >= from) &&
          (!to || calendarDate(m.occurredAt ?? m.created) <= to),
      );
    const projects = new Set(meetings.map((m) => m.projectId));
    const records =
      full || !meetings.length
        ? []
        : this.all<RecordItem>("records").filter((r) =>
            projects.has(r.projectId),
          );
    return searchTranscript(question, meetings, records, full, history);
  }
  close() {
    this.db.close();
  }
}

export function validateClaims(
  claims: Claim[],
  segments: Meeting["segments"],
  records: RecordItem[],
  speakers: Record<string, string> = {},
  frames: VisualFrame[] = [],
) {
  for (const c of claims) {
    checkEvidence(c.evidence, segments, frames);
    if (c.owner && isAnonymousSpeakerLabel(c.owner))
      throw new Error(
        `负责人 ${c.owner} 是匿名说话人标签，不能作为已确认姓名；owner 应为 null，保留发言引用供核对`,
      );
    for (const ref of c.parameterRefs ?? []) {
      const frame = frames.find((f) => f.id === ref.frameId);
      if (
        !frame?.parameters?.[ref.index] ||
        !c.evidence.some((e) => e.frameId === ref.frameId)
      )
        throw new Error("参数引用不存在或缺少对应画面证据");
    }
    if (
      new Set(c.evidence.flatMap((e) => (e.frameId ? [e.frameId] : []))).size >
      2
    )
      throw new Error("每条最多引用两张画面");
    const speech = c.evidence.filter((e) => e.segmentId);
    if (
      !speech.length &&
      (c.kind === "decision" ||
        c.kind === "todo" ||
        c.owner ||
        c.due ||
        c.change !== "new")
    )
      throw new Error(
        "仅有画面不能确认决策、待办、负责人、期限或完成状态；需要明确发言证据",
      );
    const quotes = speech.map((e) => e.quote).join("\n");
    const mappedSelf =
      c.owner &&
      c.evidence.some((e) => {
        const segment = segments.find((s) => s.id === e.segmentId);
        return (
          segment &&
          speakers[segment.speaker] === c.owner &&
          /我|\bI\b/.test(segment.text)
        );
      });
    if (c.owner && !quotes.includes(c.owner) && !mappedSelf)
      throw new Error(
        `负责人 ${c.owner} 缺少归属依据：${c.text}。负责人必须直接出现在引用原文中，或来自该片段的人工姓名映射且原片段包含我/I与本人承担任务的完整连续原文。引文应保留第一人称主语及行动，不能确认则 owner=null。`,
      );
    if (c.due && !quotes.includes(c.due))
      throw new Error("期限必须直接出现在引用原文中（保留原话）");
    if (
      c.targetId &&
      !records.some((r) => r.id === c.targetId && r.kind === c.kind)
    )
      throw new Error("无效的更新目标");
    if ((c.change === "new") !== !c.targetId)
      throw new Error("更新动作与目标不一致");
  }
}
