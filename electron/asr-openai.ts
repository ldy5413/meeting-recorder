import { Agent } from "undici";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { SegmentSchema, type Segment } from "../shared/types";

/**
 * OpenAI 兼容转录协议声明。
 *
 * 请求：POST {asrUrl}/v1/audio/transcriptions（multipart/form-data）
 * - file:             16 kHz 单声道 16-bit FLAC（.flac，audio/flac）。
 *                     从原始媒体在本机转码并缓存；上传大小和时长上限由服务端决定。
 * - model:            服务端模型名，来自设置"转录模型名称"（必填）
 * - language:         "zh" | "en"，会议转写语言
 * - response_format:  固定 "diarized_json"，要求服务端返回说话人回合分段；
 *                     仅支持纯文本格式的服务会缺失 segments，任务会以
 *                     "未返回分段"失败
 * - prompt:           可选，会议关键词列表（空格连接），用于术语偏向；
 *                     参照 2026-09 内置模型评估口径，只传关键词不传背景
 *
 * 响应：diarized_json，HTTP 200 时 segments 必须存在；忙时服务返回
 * 429 {"error":{"code":"busy_retry_later"}}，客户端按 busy 退避重试；
 * 5xx 延迟重试一次后仍失败则任务失败并保留服务端错误码；413 等其余
 * 状态码不重试，直接报错。
 *
 * 客户端映射（mapDiarizedSegments）：
 * - id:        应用重新生成 uuid（服务端 id 仅用于诊断）
 * - speaker:   SPEAKER_NN → speaker-(NN+1)；UNKNOWN/缺失 → unknown，
 *              并置 needsReview；其他标签原样保留（截断到 100 字符）
 * - 分段:      end < start 或纯空白文本的分段丢弃；text 去首尾空白；
 *              服务对短应答可能返回 end == start 的零时长段，原样保留
 * - 时间戳:    整场单请求，服务返回全局时间轴，直接入库
 */

export const DiarizedSegmentSchema = z.object({
  id: z.string().max(200).optional(),
  start: z.number().finite().min(0),
  end: z.number().finite().min(0),
  speaker: z.string().min(1).max(100).optional(),
  text: z.string(),
});
export type DiarizedSegment = z.infer<typeof DiarizedSegmentSchema>;

export const DiarizedTranscriptionSchema = z.object({
  text: z.string().optional(),
  task: z.string().optional(),
  language: z.string().max(100).optional(),
  duration: z.number().finite().min(0).optional(),
  segments: z.array(DiarizedSegmentSchema),
});
export type DiarizedTranscription = z.infer<typeof DiarizedTranscriptionSchema>;

export const OPENAI_ASR_TIMEOUT_MS = 1_800_000;
// Long synchronous transcriptions can exceed fetch's separate 5-minute headers timeout.
export const asrDispatcher = new Agent({
  headersTimeout: OPENAI_ASR_TIMEOUT_MS,
});

/** 重试延迟（毫秒）；测试可改短。busy 用尽后任务失败，serverError 只重试一次。 */
export const openAiRetry = {
  busy: [15_000, 30_000, 60_000],
  serverError: 5_000,
};

export function retryDelayMs(status: number, attempt: number): number | null {
  if (status === 429) return openAiRetry.busy[attempt] ?? null;
  if (status >= 500) return attempt === 0 ? openAiRetry.serverError : null;
  return null;
}

export function mapDiarizedSegments(result: DiarizedTranscription): Segment[] {
  const segments: Segment[] = [];
  for (const s of result.segments) {
    if (!(s.end >= s.start)) continue;
    const text = s.text.trim();
    if (!text) continue;
    const label = s.speaker?.slice(0, 100);
    const numbered = /^SPEAKER_(\d{1,3})$/i.exec(label ?? "");
    const speaker = numbered
      ? `speaker-${Number(numbered[1]) + 1}`
      : !label || label.toLowerCase() === "unknown"
        ? "unknown"
        : label;
    segments.push(
      SegmentSchema.parse({
        id: randomUUID(),
        start: s.start,
        end: s.end,
        speaker,
        text,
        needsReview: speaker === "unknown" || undefined,
      }),
    );
  }
  return segments;
}
