import * as tar from "tar";
import {
  mkdirSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  copyFileSync,
  readFileSync,
  writeFileSync,
  renameSync,
  rmSync,
  existsSync,
} from "node:fs";
import { join, dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Store } from "./store";
import { validateConversations } from "./conversations";
import { z } from "zod";
import {
  Id,
  SegmentSchema,
  ClaimSchema,
  FrameSchema,
  VideoSchema,
  ContextSchema,
  SettingsSchema,
  MemorySettingsSchema,
  MeetingMinutesSchema,
} from "../shared/types";
import { ResolvedLanguageSchema } from "../shared/language";
import { validateMinutes } from "../shared/minutes";
import { ambientDefaults, cleanupBefore } from "../shared/ambient";

const maxBytes = 30 * 1024 ** 3;
const sizeError = "备份超过 30 GB 安全上限";
const directory =
  /^(audio|frames|ambient(?:\/(?:audio|frames)(?:\/[a-f0-9-]{36})?)?)$/;
const audioFile =
  /^audio\/[a-f0-9-]{36}(?:-(?:mic|system|speech|capture))?\.(wav|mp3|m4a|mp4|ogg|webm|flac)$/i;
const frameFile = /^frames\/[a-f0-9-]{36}\.jpg$/i;
const ambientFile =
  /^ambient\/(?:audio\/([a-f0-9-]{36})\/\1-\d+\.webm|frames\/([a-f0-9-]{36})\/\2-[a-f0-9-]{36}\.jpg)$/;

function* ambientMedia(db: DatabaseSync) {
  const roots = new Map<string, string>();
  for (const row of db
    .prepare("SELECT id,data FROM ambient_sessions")
    .iterate()) {
    const session = JSON.parse(row.data as string);
    if (
      session.id !== row.id ||
      !Id.safeParse(row.id).success ||
      !session.settings ||
      typeof session.settings !== "object" ||
      Array.isArray(session.settings)
    )
      throw new Error("全天记录会话无效");
    roots.set(session.id, session.settings.storageDirectory?.trim() ?? "");
  }
  for (const [table, kind] of [
    ["ambient_clips", "audio"],
    ["ambient_frames", "frames"],
  ]) {
    for (const row of db.prepare(`SELECT data FROM ${table}`).iterate()) {
      const item = JSON.parse(row.data as string);
      const root = roots.get(item.sessionId);
      const path = `ambient/${kind}/${item.sessionId}/${item.file}`;
      if (root === undefined || !ambientFile.test(path))
        throw new Error("全天记录素材路径无效");
      yield { path, root, item, kind };
    }
  }
}

export async function backup(
  store: Store,
  library: string,
  destination: string,
  retentionDays = ambientDefaults.retentionDays,
) {
  store.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  const now = new Date();
  const cutoff = cleanupBefore(now, retentionDays).getTime();
  const files = new Map<string, string>();
  let bytes = 0;
  function include(path: string, source: string) {
    const stat = lstatSync(source);
    if (!stat.isFile()) throw new Error("备份素材不是普通文件");
    bytes += stat.size;
    if (bytes > maxBytes) throw new Error(sizeError);
    files.set(path, source);
  }
  include("library.sqlite", store.path);
  for (const kind of ["audio", "frames"]) {
    const folder = join(library, kind);
    if (!existsSync(folder)) continue;
    for (const file of readdirSync(folder)) {
      const path = `${kind}/${file}`;
      if (audioFile.test(path) || frameFile.test(path))
        include(path, join(folder, file));
    }
  }
  const ambient: string[] = [];
  let missingAmbient = 0;
  for (const { path, root, item, kind } of ambientMedia(store.db)) {
    if (!item.retained && Date.parse(item.endedAt ?? item.capturedAt) < cutoff)
      continue;
    const source = join(
      root || join(library, "ambient"),
      kind,
      item.sessionId,
      item.file,
    );
    // Earlier backups and cleanup leave metadata after the file is gone.
    if (!existsSync(source)) {
      if ((root && !existsSync(dirname(source))) || item.retained)
        throw new Error("全天记录素材不可用，请检查存储目录后再备份");
      missingAmbient++;
      continue;
    }
    if (files.has(path)) continue;
    include(path, source);
    ambient.push(path);
  }
  const manifest = JSON.stringify({
    format: "meeting-recorder",
    version: 4,
    created: now.toISOString(),
    ambient,
  });
  if (bytes + Buffer.byteLength(manifest) > maxBytes)
    throw new Error(sizeError);
  const staging = mkdtempSync(join(dirname(library), "backup-"));
  try {
    writeFileSync(join(staging, "manifest.json"), manifest);
    for (const folder of ["audio", "frames", "ambient"])
      mkdirSync(join(staging, folder));
    bytes = Buffer.byteLength(manifest);
    for (const [path, source] of files) {
      const target = join(staging, path);
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(source, target);
      bytes += lstatSync(target).size;
      if (bytes > maxBytes) throw new Error(sizeError);
    }
    await tar.c({ gzip: true, file: destination, cwd: staging }, [
      "manifest.json",
      "library.sqlite",
      "audio",
      "frames",
      "ambient",
    ]);
    return { missingAmbient };
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}
export async function stageRestore(archive: string, library: string) {
  const staging = mkdtempSync(join(dirname(library), "restore-"));
  let bytes = 0;
  let invalid = "";
  const seen = new Set<string>();
  const ambient = new Set<string>();
  try {
    await tar.t({
      file: archive,
      onReadEntry(entry) {
        const p =
          entry.type === "Directory"
            ? entry.path.replace(/\/$/, "")
            : entry.path;
        const allowed =
          entry.type === "Directory"
            ? directory.test(p)
            : entry.type === "File" &&
              (p === "manifest.json" ||
                p === "library.sqlite" ||
                audioFile.test(p) ||
                frameFile.test(p) ||
                ambientFile.test(p));
        if (!allowed || seen.has(p)) invalid = "备份包含不安全或重复路径";
        seen.add(p);
        if (ambientFile.test(p)) ambient.add(p);
        bytes += entry.size;
        if (bytes > maxBytes) invalid = sizeError;
      },
    });
    if (invalid) throw new Error(invalid);
    await tar.x({
      file: archive,
      cwd: staging,
      strict: true,
      noChmod: true,
      noMtime: true,
    });
    const manifest = JSON.parse(
      readFileSync(join(staging, "manifest.json"), "utf8"),
    );
    if (
      manifest.format !== "meeting-recorder" ||
      ![1, 2, 3, 4].includes(manifest.version)
    )
      throw new Error("备份版本不兼容");
    const expected =
      manifest.version === 4 ? z.array(z.string()).parse(manifest.ambient) : [];
    if (
      expected.length !== ambient.size ||
      new Set(expected).size !== ambient.size ||
      expected.some((path) => !ambient.has(path))
    )
      throw new Error("备份全天记录素材缺失或路径无效");
    let hasAmbient = false;
    const path = join(staging, "library.sqlite");
    const db = new DatabaseSync(path, {
      readOnly: true,
    });
    try {
      const preferences = db
        .prepare("SELECT value FROM meta WHERE key='languagePreferences'")
        .get();
      if (preferences)
        SettingsSchema.pick({
          uiLanguage: true,
          defaultReportLanguage: true,
        }).parse(JSON.parse(preferences.value as string));
      if (
        db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type IN ('trigger','view')",
          )
          .all().length
      )
        throw new Error("备份包含非标准数据库对象");
      if (db.prepare("PRAGMA integrity_check").get()?.integrity_check !== "ok")
        throw new Error("备份数据库损坏");
      if (
        db.prepare("SELECT value FROM meta WHERE key='schema'").get()?.value !==
        "1"
      )
        throw new Error("数据库版本不兼容");
      hasAmbient = !!db
        .prepare(
          "SELECT name FROM sqlite_master WHERE name IN ('ambient_sessions','ambient_clips','ambient_frames')",
        )
        .get();
      if (hasAmbient)
        for (const media of ambientMedia(db)) ambient.delete(media.path);
      if (ambient.size) throw new Error("备份全天记录素材缺少对应记录");
      validateConversations(db);
      for (const row of db.prepare("SELECT data FROM meetings").all()) {
        const m = z
          .object({
            id: Id,
            title: z.string(),
            projectId: Id.nullable(),
            created: z.string(),
            deletedAt: z.string().datetime().optional(),
            status: z.enum(["empty", "ready", "recording", "interrupted"]),
            audio: z.string().nullable(),
            capture: z
              .object({
                status: z.enum([
                  "recording",
                  "finalizing",
                  "failed",
                  "complete",
                ]),
                sourceName: z.string(),
                bytes: z
                  .number()
                  .int()
                  .min(0)
                  .max(24 * 1024 ** 3),
                nextSeq: z.number().int().min(0),
              })
              .optional(),
            video: VideoSchema.optional(),
            context: ContextSchema.optional(),
            sampleRate: z.number().min(8000).max(96000),
            version: z.number().int().min(0),
            segments: z.array(SegmentSchema),
            speakers: z.record(z.string(), z.string()),
            analyses: z.array(
              z.object({
                language: ResolvedLanguageSchema.optional(),
                id: Id,
                version: z.number().int(),
                created: z.string(),
                raw: z.string(),
                claims: z.array(ClaimSchema),
                minutes: z.array(MeetingMinutesSchema).optional(),
                editedNotes: z.string().nullable(),
                visual: z
                  .object({
                    revision: z.number().int().min(0),
                    frames: z.array(FrameSchema),
                    topicFiltered: z.boolean().optional(),
                  })
                  .optional(),
              }),
            ),
          })
          .parse(JSON.parse(row.data as string));
        for (const analysis of m.analyses) {
          const ids = new Set<string>();
          for (const minutes of analysis.minutes ?? []) {
            if (minutes.analysisId !== analysis.id || ids.has(minutes.id))
              throw new Error("备份纪要来源或版本标识无效");
            ids.add(minutes.id);
            validateMinutes(minutes.content, analysis.claims.length);
            const resolved = new Set<number>();
            for (const r of minutes.resolutions ?? []) {
              if (
                resolved.has(r.sourceIndex) ||
                !analysis.claims[r.sourceIndex] ||
                (analysis.version === m.version &&
                  r.evidence.some(
                    (e) =>
                      !m.segments.some(
                        (s) => s.id === e.segmentId && s.text === e.quote,
                      ),
                  ))
              )
                throw new Error("备份纪要来源或版本标识无效");
              resolved.add(r.sourceIndex);
            }
          }
        }
        if (
          m.capture &&
          m.capture.status !== "complete" &&
          !seen.has(`audio/${m.id}-capture.webm`)
        )
          throw new Error("备份缺少待恢复的录像数据");
        if (m.audio) {
          if (
            !/^[a-f0-9-]{36}\.(wav|mp3|m4a|mp4|ogg|webm|flac)$/i.test(
              m.audio,
            ) ||
            !seen.has(`audio/${m.audio}`)
          )
            throw new Error("备份录音缺失或路径无效");
        }
        for (const frame of [
          ...(m.video?.frames ?? []),
          ...m.analyses.flatMap((a) => a.visual?.frames ?? []),
        ])
          if (!seen.has(`frames/${frame.file}`))
            throw new Error("备份画面缺失");
      }
      for (const table of ["projects", "records", "jobs"]) {
        for (const row of db.prepare(`SELECT id,data FROM ${table}`).all()) {
          const value = JSON.parse(row.data as string);
          if (table === "projects" && value.memory !== undefined)
            MemorySettingsSchema.parse(value.memory);
          if (table === "projects" && value.context)
            ContextSchema.parse(value.context);
          if (table === "jobs" && value.language)
            ResolvedLanguageSchema.parse(value.language);
          Id.parse(value.id);
          if (value.id !== row.id) throw new Error("备份记录标识不一致");
        }
      }
    } finally {
      db.close();
    }
    // Never use an archived machine's storage root, including in legacy backups.
    if (hasAmbient) {
      const restored = new DatabaseSync(path);
      try {
        restored.exec("BEGIN");
        const update = restored.prepare(
          "UPDATE ambient_sessions SET data=? WHERE id=?",
        );
        for (const row of restored
          .prepare("SELECT id,data FROM ambient_sessions")
          .all()) {
          const session = JSON.parse(row.data as string);
          session.settings.storageDirectory = "";
          update.run(JSON.stringify(session), row.id);
        }
        restored.exec("COMMIT");
      } finally {
        restored.close();
      }
    }
    return staging;
  } catch (e) {
    rmSync(staging, { recursive: true, force: true });
    throw e;
  }
}
export function activateRestore(staging: string, library: string) {
  const previous = `${library}-before-restore-${Date.now()}`;
  renameSync(library, previous);
  try {
    renameSync(staging, library);
  } catch (e) {
    renameSync(previous, library);
    throw e;
  }
  return previous;
}
