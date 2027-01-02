import { spawn } from "node:child_process";
import {
  copyFile,
  mkdir,
  readFile,
  rename,
  stat,
  unlink,
} from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, dirname, extname, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import {
  VideoSchema,
  type Meeting,
  type Video,
  type VisualFrame,
} from "../shared/types";
import type { Store } from "./store";

export const frameDirectory = (audioDir: string) =>
  join(dirname(audioDir), "frames");

/** Argument arrays, hidden child processes and bounded output; never invoke a shell. */
export async function mediaCommand(
  tool: "ffmpeg" | "ffprobe",
  args: string[],
  signal?: AbortSignal,
  consume?: (chunk: Buffer) => void,
  input?: Buffer,
) {
  signal?.throwIfAborted();
  const executable = process.env[tool.toUpperCase()] || tool;
  return new Promise<Buffer>((resolveResult, reject) => {
    const child = spawn(executable, args, {
      windowsHide: true,
      signal,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stderr = "",
      bytes = 0,
      failure: Error | undefined;
    child.stdin.on("error", (error) => {
      if (input) failure ??= error;
    });
    child.stdin.end(input);
    const chunks: Buffer[] = [];
    child.stderr.on("data", (b) => {
      stderr = (stderr + b.toString()).slice(-4000);
    });
    child.stdout.on("data", (b: Buffer) => {
      try {
        if (consume) consume(b);
        else {
          bytes += b.length;
          if (bytes > 8 * 1024 * 1024) throw new Error("媒体工具输出过大");
          chunks.push(b);
        }
      } catch (e) {
        failure = e as Error;
        child.kill();
      }
    });
    // On abort Windows can still hold the JPEG files until the child closes.
    child.on("error", (e: NodeJS.ErrnoException) => {
      failure ??=
        e.code === "ENOENT"
          ? new Error(
              `未找到 ${tool}。录像导入与画面提取需要本机 FFmpeg，请安装并加入 PATH，或设置 ${tool.toUpperCase()} 可执行文件路径。`,
            )
          : e;
    });
    child.on("close", (code) => {
      if (failure) reject(failure);
      else if (code !== 0)
        reject(new Error(`${tool} 处理失败 (${code})：${stderr.slice(-1500)}`));
      else resolveResult(Buffer.concat(chunks));
    });
  });
}

export async function probeVideo(
  file: string,
  signal?: AbortSignal,
): Promise<Video | undefined> {
  const raw = await mediaCommand(
    "ffprobe",
    [
      "-v",
      "error",
      "-show_entries",
      "format=duration:stream=codec_type,width,height:stream_disposition=attached_pic",
      "-of",
      "json",
      resolve(file),
    ],
    signal,
  );
  const probe = JSON.parse(raw.toString());
  const video = probe.streams?.find(
    (s: any) => s.codec_type === "video" && !s.disposition?.attached_pic,
  );
  if (!video) return undefined;
  return VideoSchema.parse({
    duration: Number(probe.format.duration),
    width: video.width,
    height: video.height,
    hasAudio: probe.streams.some((s: any) => s.codec_type === "audio"),
    revision: 0,
    extracted: false,
    frames: [],
  });
}

export async function importMedia(
  store: Store,
  audioDir: string,
  id: string,
  source: string,
) {
  const before = store.get<Meeting>("meetings", id);
  if (before.audio || before.segments.length || before.status === "recording")
    throw new Error("请新建会议导入，以保留现有原始资料");
  const ext = extname(source).toLowerCase();
  if (![".wav", ".mp3", ".m4a", ".mp4", ".ogg", ".webm", ".flac"].includes(ext))
    throw new Error("不支持此格式");
  const video = [".mp4", ".webm"].includes(ext)
    ? await probeVideo(source, AbortSignal.timeout(30000))
    : undefined;
  const name = `${id}${ext}`,
    destination = join(audioDir, name),
    temporary = `${destination}.${randomUUID()}.tmp`;
  await mkdir(audioDir, { recursive: true });
  try {
    await copyFile(source, temporary);
    const latest = store.get<Meeting>("meetings", id);
    if (latest.audio || latest.segments.length || latest.status === "recording")
      throw new Error("会议内容已改变，请新建会议导入");
    await rename(temporary, destination);
    latest.audio = name;
    latest.video = video;
    latest.mediaType = video ? "video" : "audio";
    latest.status = "ready";
    store.put("meetings", latest);
    return latest;
  } finally {
    await unlink(temporary).catch(() => {});
  }
}

export async function captureFrame(
  source: string,
  directory: string,
  start: number,
  end: number,
  signal?: AbortSignal,
): Promise<VisualFrame> {
  return (await captureBatch(source, directory, [start], end, signal))[0];
}

async function discardFrames(directory: string, frames: VisualFrame[]) {
  await Promise.all(
    frames.map((f) => unlink(join(directory, f.file)).catch(() => {})),
  );
}

async function captureBatch(
  source: string,
  directory: string,
  times: number[],
  end: number,
  signal?: AbortSignal,
): Promise<VisualFrame[]> {
  await mkdir(directory, { recursive: true });
  const frames = times.map((start, i) => {
    const id = randomUUID();
    return {
      id,
      file: `${id}.jpg`,
      start,
      end: times[i + 1] ?? end,
      title: "待识别画面",
      text: "",
      uncertain: "",
      excluded: false,
    };
  });
  // Separate input seeks preserve each capture's native dimensions on resized recordings.
  try {
    await mediaCommand(
      "ffmpeg",
      [
        "-nostdin",
        "-v",
        "error",
        ...frames.flatMap((f) => [
          "-threads",
          "1",
          "-ss",
          String(f.start),
          "-i",
          resolve(source),
        ]),
        ...frames.flatMap((f, i) => [
          "-map",
          `${i}:v:0`,
          "-frames:v",
          "1",
          "-q:v",
          "2",
          "-threads",
          "1",
          "-update",
          "1",
          join(directory, f.file),
        ]),
      ],
      signal,
    );
    for (const frame of frames)
      if (!(await stat(join(directory, frame.file))).size)
        throw new Error("未能读取该时刻的画面");
    return frames;
  } catch (error) {
    await discardFrames(directory, frames);
    signal?.throwIfAborted();
    if (frames.length === 1) throw error;
    const singles: VisualFrame[] = [];
    try {
      for (const frame of frames)
        singles.push(
          await captureFrame(source, directory, frame.start, frame.end, signal),
        );
      return singles;
    } catch (error) {
      await discardFrames(directory, singles);
      throw error;
    }
  }
}

export type Screenshot = { width: number; height: number; pixels: Buffer };

// Electron returns BGRA. Only skip black/white after checking the entire image;
// neither a thumbnail nor the amount of text can prove a slide is empty.
export function inspectPixels({ width, height, pixels }: Screenshot) {
  const background = pixels[0] < 128 ? 0 : 255;
  let blank = pixels.length === width * height * 4 && pixels.length > 0;
  for (let i = 0; blank && i < pixels.length; i += 4) {
    blank =
      pixels[i + 3] === 255 &&
      Math.abs(pixels[i] - background) <= 3 &&
      Math.abs(pixels[i + 1] - background) <= 3 &&
      Math.abs(pixels[i + 2] - background) <= 3;
  }
  // A sampled edge map estimates density and selects candidates for a full
  // comparison. It is never used on its own to discard or reuse a picture.
  const samples = new Uint8Array(80 * 45);
  const gray = (i: number) =>
    (pixels[i] + 2 * pixels[i + 1] + pixels[i + 2]) / 4;
  let edges = 0;
  for (let y = 0; y < 45; y++) {
    const row = Math.round((y * (height - 1)) / 44) * width;
    for (let x = 0; x < 80; x++) {
      const col = Math.round((x * (width - 1)) / 79);
      const i = (row + col) * 4;
      const value = gray(i);
      samples[y * 80 + x] = value;
      if (
        (col && Math.abs(value - gray(i - 4)) > 40) ||
        (row && Math.abs(value - gray(i - width * 4)) > 40)
      )
        edges++;
    }
  }
  return {
    width,
    height,
    blank,
    samples,
    dense: edges > samples.length * 0.15,
  };
}

// Compare all full-resolution channels. A single changed glyph must defeat reuse.
export function samePixels(a: Uint8Array, b: Uint8Array) {
  if (!a.length || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++)
    if (Math.abs(a[i] - b[i]) > 3) return false;
  return true;
}

export function visualDifference(a: Uint8Array, b: Uint8Array) {
  let changed = 0;
  for (let i = 0; i < a.length; i++) if (Math.abs(a[i] - b[i]) > 22) changed++;
  return changed / a.length;
}

export function selectFrameTimes(pixels = 160 * 90) {
  // Planar YUV444: retain the luma threshold and count strong chroma-only
  // changes (e.g. a red/green status switch) at the same pixel just once.
  function difference(a: Buffer, b: Buffer) {
    if (a.length === pixels) return visualDifference(a, b);
    let changed = 0;
    for (let i = 0; i < pixels; i++)
      if (
        Math.abs(a[i] - b[i]) > 22 ||
        Math.abs(a[i + pixels] - b[i + pixels]) > 32 ||
        Math.abs(a[i + 2 * pixels] - b[i + 2 * pixels]) > 32
      )
        changed++;
    return changed / pixels;
  }
  const times: number[] = [];
  let previous: Buffer | undefined;
  let candidate: { frame: Buffer; time: number; since: number } | undefined;
  function keep(frame: Buffer, time: number) {
    times.push(time);
    previous = Buffer.from(frame);
    candidate = undefined;
    if (times.length > 600)
      throw new Error(
        "画面变化过多，超过 600 张分析上限，请缩短录像或分段导入",
      );
  }
  return {
    add(frame: Buffer, time: number) {
      const elapsed = time - (times.at(-1) ?? 0);
      if (!previous || elapsed >= 90) return keep(frame, time);
      if (elapsed < 4) return;
      // A small but persistent local edit may be a new value in a table.
      const changed = difference(frame, previous);
      if (candidate) {
        const drift = difference(frame, candidate.frame);
        // Returning to a slide can leave a small cursor or toolbar change.
        if (
          changed < 0.018 &&
          drift > 0.018 &&
          difference(candidate.frame, previous) > 0.018
        )
          return keep(candidate.frame, candidate.time);
        if (drift < Math.min(0.003, changed / 2))
          return keep(candidate.frame, candidate.time);
        // Do not wait indefinitely for scrolling or a live demonstration to stop.
        if (time - candidate.since >= 4 && changed > 0.018)
          return keep(frame, time);
      }
      if (changed < 8 / pixels) {
        candidate = undefined;
        return;
      }
      candidate = {
        frame: Buffer.from(frame),
        time,
        since: candidate?.since ?? time,
      };
    },
    finish() {
      if (candidate) keep(candidate.frame, candidate.time);
      return times;
    },
  };
}

/** Low-resolution 2s scan detects transitions; full-resolution JPEGs retain fine text. */
export async function* extractFrameBatches(
  source: string,
  directory: string,
  duration: number,
  progress: (step: string) => void,
  signal?: AbortSignal,
  prefix: VisualFrame[] = [],
) {
  if (duration > 6 * 3600)
    throw new Error("当前支持最多 6 小时录像分析，请分段导入");
  const pixels = 160 * 90,
    sampleBytes = pixels * 3,
    scan = selectFrameTimes(pixels);
  let pending = Buffer.alloc(0),
    sample = 0,
    reported = -1;
  await mediaCommand(
    "ffmpeg",
    [
      "-nostdin",
      "-v",
      "error",
      // Screen recordings can resize mid-stream. Restarting fps would reset
      // start_time and pad from zero again, breaking the sample * 2 timeline.
      // scale/pad evaluate each frame so they handle the changing dimensions.
      "-reinit_filter:v",
      "0",
      "-i",
      resolve(source),
      "-an",
      "-vf",
      "fps=fps=1/2:start_time=0,scale=160:90:force_original_aspect_ratio=decrease:eval=frame:out_range=full,pad=160:90:(ow-iw)/2:(oh-ih)/2:eval=frame,format=yuv444p",
      "-f",
      "rawvideo",
      "pipe:1",
    ],
    signal,
    (chunk) => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= sampleBytes) {
        const frame = pending.subarray(0, sampleBytes),
          time = sample++ * 2;
        pending = pending.subarray(sampleBytes);
        if (time < duration) scan.add(frame, time);
        const percent = Math.min(100, Math.floor((time / duration) * 100));
        if (percent !== reported && percent % 5 === 0) {
          progress(`扫描画面变化 ${percent}%`);
          reported = percent;
        }
      }
    },
  );
  const times = scan.finish();
  if (!times.length) throw new Error("录像没有可解码画面");
  if (prefix.some((f, i) => times[i] !== f.start))
    throw new Error("录像选帧时间已变化，无法继续提取");
  const size = 4;
  const capture = (i: number) =>
    captureBatch(
      source,
      directory,
      times.slice(i, i + size),
      times[i + size] ?? duration,
      signal,
    );
  // One local seek may overlap inference. Never start a second model call or
  // publish a prefetched file until the consumer takes ownership of its batch.
  let next: Promise<VisualFrame[]> | undefined;
  try {
    for (let i = prefix.length; i < times.length; i += size) {
      signal?.throwIfAborted();
      progress(
        `保存清晰画面 ${Math.min(i + size, times.length)}/${times.length}`,
      );
      next ??= capture(i);
      const frames = await next;
      signal?.throwIfAborted();
      next = i + size < times.length ? capture(i + size) : undefined;
      // The consumer may still be waiting on a slow model when FFmpeg fails.
      // Observe the rejection now and propagate it on the next iteration.
      next?.catch(() => {});
      yield { frames, total: times.length };
    }
  } finally {
    if (next) await discardFrames(directory, await next.catch(() => []));
  }
}

export async function extractFrames(
  ...args: Parameters<typeof extractFrameBatches>
) {
  const frames: VisualFrame[] = [];
  for await (const batch of extractFrameBatches(...args))
    frames.push(...batch.frames);
  return frames;
}

export async function videoAudio(
  audioDir: string,
  meeting: Meeting,
  signal?: AbortSignal,
) {
  if (!meeting.video || meeting.mediaType === "audio")
    return join(audioDir, meeting.audio!);
  return speechAudio(audioDir, meeting, "wav", signal);
}

export async function speechAudio(
  audioDir: string,
  meeting: Meeting,
  format: "wav" | "flac",
  signal?: AbortSignal,
) {
  if (meeting.video && meeting.mediaType !== "audio" && !meeting.video.hasAudio)
    throw new Error("此录像没有音轨，可直接识别画面并生成画面分析");
  const output = join(audioDir, `${meeting.id}-speech.${format}`);
  if (existsSync(output) && (await stat(output)).size > 44) return output;
  const temporary = `${output}.tmp`;
  await encodeSpeechAudio(
    join(audioDir, meeting.audio!),
    temporary,
    format,
    signal,
  );
  await rename(temporary, output);
  return output;
}

export function encodeSpeechAudio(
  input: string,
  output: string,
  format: "wav" | "flac",
  signal?: AbortSignal,
) {
  return mediaCommand(
    "ffmpeg",
    [
      "-nostdin",
      "-y",
      "-v",
      "error",
      "-i",
      input,
      "-vn",
      "-map",
      "0:a:0",
      "-af",
      "aresample=16000:async=1:first_pts=0",
      "-ac",
      "1",
      "-ar",
      "16000",
      "-map_metadata",
      "-1",
      "-sample_fmt",
      "s16",
      "-c:a",
      format === "flac" ? "flac" : "pcm_s16le",
      "-f",
      format,
      output,
    ],
    signal,
  );
}

// FFmpeg writes 8-bit baseline JPEGs with three components. Use the SOF0
// dimensions only for grouping and deciding whether a bitmap is worth decoding.
const jpegHeader = Buffer.from([0xff, 0xc0, 0, 17, 8]);
export async function readScreenshot(directory: string, frame: VisualFrame) {
  if (!/^[a-f0-9-]{36}\.jpg$/i.test(frame.file))
    throw new Error("画面路径无效");
  const bytes = await readFile(join(directory, frame.file));
  if (bytes.length > 8 * 1024 * 1024)
    throw new Error("单张画面超过 8 MB，请降低源视频分辨率");
  const start = bytes.subarray(0, 2048).indexOf(jpegHeader);
  const known = start >= 0 && bytes[start + 9] === 3;
  return {
    picture: `data:image/jpeg;base64,${bytes.toString("base64")}`,
    size: bytes.length,
    width: known ? bytes.readUInt16BE(start + 7) : undefined,
    height: known ? bytes.readUInt16BE(start + 5) : undefined,
  };
}

export async function frameImage(directory: string, frame: VisualFrame) {
  return (await readScreenshot(directory, frame)).picture;
}
