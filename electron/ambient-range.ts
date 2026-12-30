import { createHash, randomUUID } from "node:crypto";
import { constants, renameSync, unlinkSync } from "node:fs";
import { copyFile, mkdir, stat } from "node:fs/promises";
import { join } from "node:path";
import type { AmbientRangePreview } from "../shared/ambient";
import type { Request, VisualFrame } from "../shared/types";
import { materializeAmbientAudio } from "./ambient-promotion";
import type { Store } from "./store";

type RangeRequest = Omit<
  Extract<Request, { op: "ambient.range.create" }>,
  "op"
>;

async function selectMedia(
  store: Store,
  library: string,
  { start, end }: Pick<RangeRequest, "start" | "end">,
) {
  const media = store.ambientMediaBetween(start, end);
  const roots = new Map<string, string>();
  const path = (
    item: { sessionId: string; file: string },
    kind: "audio" | "frames",
  ) => {
    const { sessionId, file } = item;
    if (
      !/^[a-f0-9-]{36}$/i.test(sessionId) ||
      !(kind === "audio" ? /^[a-f0-9-]+\.webm$/i : /^[a-f0-9-]+\.jpg$/i).test(
        file,
      )
    )
      throw new Error("全天素材路径无效");
    if (!roots.has(sessionId))
      roots.set(
        sessionId,
        store.ambientSession(sessionId).settings.storageDirectory?.trim() ||
          join(library, "ambient"),
      );
    return join(roots.get(sessionId)!, kind, sessionId, file);
  };
  const clips: AmbientRangePreview["clips"] = [],
    frames: AmbientRangePreview["frames"] = [],
    gaps: AmbientRangePreview["gaps"] = [];
  let cursor = start;
  for (const clip of media.clips) {
    const { id, sessionId, file, startedAt, endedAt } = clip;
    const info = await stat(path(clip, "audio")).catch(() => undefined);
    if (
      !info?.isFile() ||
      !info.size ||
      info.size !== clip.bytes ||
      endedAt <= startedAt
    )
      continue;
    clips.push({ id, sessionId, file, startedAt, endedAt });
    if (Date.parse(startedAt) - Date.parse(cursor) >= 1000)
      gaps.push([cursor, startedAt]);
    if (endedAt > cursor) cursor = endedAt;
  }
  if (Date.parse(end) - Date.parse(cursor) >= 1000) gaps.push([cursor, end]);
  for (const frame of media.frames) {
    const info = await stat(path(frame, "frames")).catch(() => undefined);
    if (info?.isFile() && info.size) frames.push(frame);
  }
  const missing =
    media.clips.length + media.frames.length - clips.length - frames.length;
  const revision = createHash("sha256")
    .update(JSON.stringify([start, end, clips, frames.map((f) => f.id)]))
    .digest("hex");
  return { preview: { clips, frames, gaps, missing, revision }, path };
}

export async function ambientRange(
  store: Store,
  library: string,
  range: Pick<RangeRequest, "start" | "end">,
): Promise<AmbientRangePreview> {
  return (await selectMedia(store, library, range)).preview;
}

export async function createRangeMeeting(
  store: Store,
  library: string,
  request: RangeRequest,
) {
  const { start, end, title, projectId, includeFrames } = request;
  const { preview, path } = await selectMedia(store, library, request);
  if (preview.revision !== request.revision)
    throw new Error("时段素材已变化，请重新预览");
  if (!preview.clips.length) throw new Error("所选时段没有可用音频");
  const frames = includeFrames ? preview.frames : [];
  if (frames.length > 1000)
    throw new Error("截图超过 1000 张，请缩短时段或只保存音频");
  const offset = (at: string) =>
    Math.max(0, (Date.parse(at) - Date.parse(start)) / 1000);
  const audioDir = join(library, "audio"),
    frameDir = join(library, "frames");
  await mkdir(audioDir, { recursive: true });
  if (frames.length) await mkdir(frameDir, { recursive: true });
  const files = [join(audioDir, `${randomUUID()}-ambient.wav`)];
  try {
    await materializeAmbientAudio(
      preview.clips.map((c) => ({ ...c, path: path(c, "audio") })),
      new Date(start),
      new Date(end),
      files[0],
    );
    const visuals: VisualFrame[] = [];
    for (const frame of frames) {
      const id = randomUUID(),
        file = `${id}.jpg`,
        destination = join(frameDir, file);
      await copyFile(
        path(frame, "frames"),
        destination,
        constants.COPYFILE_EXCL,
      );
      files.push(destination);
      const time = offset(frame.capturedAt);
      visuals.push({
        id,
        file,
        start: time,
        end: time,
        title: frame.displayName.slice(0, 200),
        text: "",
        uncertain: "",
        excluded: false,
        needsRecognition: true,
      });
    }
    return store.transaction(() => {
      // Recheck inside the transaction: media preparation can outlive another confirmation.
      const candidate = request.candidateId
        ? store.ambientCandidate(request.candidateId)
        : undefined;
      if (candidate) {
        if (candidate.meetingId)
          throw new Error("该候选已关联会议，请刷新后查看。");
        if (
          end <= candidate.startedAt ||
          (candidate.status !== "candidate" &&
            candidate.endedAt &&
            start >= candidate.endedAt)
        )
          throw new Error("所选时段与会议候选不重叠。");
      }
      const meeting = store.createMeeting(title, projectId, start);
      meeting.audio = `${meeting.id}.wav`;
      const destination = join(audioDir, meeting.audio);
      renameSync(files[0], destination);
      files[0] = destination;
      meeting.mediaType = "audio";
      meeting.status = "ready";
      // Reuse the keyframe pipeline without claiming the WAV is a playable video.
      if (visuals.length)
        meeting.video = {
          duration: offset(end),
          width: frames[0].width,
          height: frames[0].height,
          hasAudio: true,
          extracted: true,
          revision: 0,
          frames: visuals,
        };
      meeting.ambientSource = {
        bufferStart: start,
        bufferEnd: end,
        clips: preview.clips.map((c) => ({
          ...c,
          offsetSeconds: offset(c.startedAt),
        })),
        frames: frames.map(({ id, sessionId, file, capturedAt }) => ({
          id,
          sessionId,
          file,
          capturedAt,
          offsetSeconds: offset(capturedAt),
        })),
      };
      if (candidate) {
        meeting.ambientSource.candidateId = candidate.id;
        const now = new Date().toISOString();
        store.putAmbientCandidate({
          ...candidate,
          status: "promoted",
          meetingId: meeting.id,
          confirmedAt: now,
          endedAt: candidate.status === "candidate" ? now : candidate.endedAt,
          bufferStart: start,
          bufferEnd: end,
        });
      }
      store.put("meetings", meeting);
      return meeting;
    });
  } catch (error) {
    for (const file of files)
      try {
        unlinkSync(file);
      } catch {
        /* Already absent or unavailable. */
      }
    throw error;
  }
}
