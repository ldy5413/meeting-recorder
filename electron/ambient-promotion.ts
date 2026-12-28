import { closeSync, ftruncateSync, openSync } from "node:fs";
import { wavHeader, writeAll } from "./audio";
import { mediaCommand } from "./video";

export async function materializeAmbientAudio(
  clips: Array<{ path: string; startedAt: string; endedAt: string }>,
  bufferStart: Date,
  bufferEnd: Date,
  output: string,
) {
  const start = bufferStart.getTime(),
    end = bufferEnd.getTime();
  const parts = clips
    .map((clip) => ({
      path: clip.path,
      origin: Date.parse(clip.startedAt),
      from: Math.max(start, Date.parse(clip.startedAt)),
      to: Math.min(end, Date.parse(clip.endedAt)),
    }))
    .filter((p) => p.to > p.from)
    .sort((a, b) => a.from - b.from);
  if (!parts.length) throw new Error("没有可物化的全天音频片段");
  // Pre-size the WAV so gaps, including a missing tail, remain silent. Small
  // batches bound Windows command length and avoid decoding hours of padding.
  const bytes = (end - start) * 96;
  const fd = openSync(output, "wx");
  try {
    writeAll(fd, wavHeader(bytes, 48000), 0);
    ftruncateSync(fd, 44 + bytes);
    for (let i = 0; i < parts.length;) {
      const base = parts[i].from;
      const args = ["-nostdin", "-v", "error", "-xerror"];
      const filters: string[] = [],
        labels: string[] = [];
      while (
        i < parts.length &&
        labels.length < 16 &&
        parts[i].from - base < 480_000
      ) {
        const part = parts[i++],
          index = labels.length;
        args.push("-i", part.path);
        filters.push(
          // Keep correlated stereo channels at unity gain before float mixing.
          `[${index}:a]aresample=48000:rematrix_maxval=1,aformat=channel_layouts=mono,` +
            `atrim=start_sample=${(part.from - part.origin) * 48}:end_sample=${(part.to - part.origin) * 48},` +
            `asetpts=PTS-STARTPTS,adelay=${(part.from - base) * 48}S[a${index}]`,
        );
        labels.push(`[a${index}]`);
      }
      filters.push(
        `${labels.join("")}amix=inputs=${labels.length}:duration=longest:normalize=0[out]`,
      );
      let offset = 44 + (base - start) * 96;
      await mediaCommand(
        "ffmpeg",
        [
          ...args,
          "-filter_complex",
          filters.join(";"),
          "-map",
          "[out]",
          "-f",
          "s16le",
          "pipe:1",
        ],
        AbortSignal.timeout(120000),
        (chunk) => {
          writeAll(fd, chunk, offset);
          offset += chunk.length;
        },
      );
    }
  } finally {
    closeSync(fd);
  }
}
