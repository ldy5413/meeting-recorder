import { existsSync } from "node:fs";
import { mediaCommand } from "./video";

export async function materializeAmbientAudio(
  clips: Array<{ path: string; startedAt: string; endedAt: string }>,
  bufferStart: Date,
  bufferEnd: Date,
  output: string,
) {
  if (!clips.length) throw new Error("没有可物化的全天音频片段");
  for (const clip of clips)
    if (!existsSync(clip.path))
      throw new Error(`全天音频片段不存在：${clip.path}`);
  const filters: string[] = [];
  const labels: string[] = [];
  for (const [index, clip] of clips.entries()) {
    const clipStart = Date.parse(clip.startedAt);
    const clipEnd = Date.parse(clip.endedAt);
    const overlapStart = Math.max(bufferStart.getTime(), clipStart);
    const overlapEnd = Math.min(bufferEnd.getTime(), clipEnd);
    if (overlapEnd <= overlapStart) continue;
    const trim = (overlapStart - clipStart) / 1000;
    const duration = (overlapEnd - overlapStart) / 1000;
    const delay = overlapStart - bufferStart.getTime();
    labels.push(`a${index}`);
    filters.push(
      `[${index}:a]aresample=48000,aformat=channel_layouts=mono,` +
        `atrim=start=${trim.toFixed(3)}:duration=${duration.toFixed(3)},` +
        `asetpts=PTS-STARTPTS,adelay=${delay}|${delay}[a${index}]`,
    );
  }
  if (!labels.length) throw new Error("全天音频片段不在候选时间范围内");
  const total = Math.max(
    0.1,
    (bufferEnd.getTime() - bufferStart.getTime()) / 1000,
  );
  filters.push(
    `${labels.map((label) => `[${label}]`).join("")}amix=inputs=${labels.length}:duration=longest:normalize=0,` +
      `atrim=duration=${total.toFixed(3)},asetpts=PTS-STARTPTS[out]`,
  );
  const args = ["-nostdin", "-v", "error"];
  for (const clip of clips) args.push("-i", clip.path);
  args.push(
    "-filter_complex",
    filters.join(";"),
    "-map",
    "[out]",
    "-ac",
    "1",
    "-ar",
    "48000",
    "-c:a",
    "pcm_s16le",
    "-y",
    output,
  );
  await mediaCommand("ffmpeg", args, AbortSignal.timeout(120000));
}
