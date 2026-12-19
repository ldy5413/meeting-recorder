import { AsyncLocalStorage } from "node:async_hooks";
import { setTimeout as wait } from "node:timers/promises";
import type { Job, Settings } from "../shared/types";

// A job can issue nested model requests, some with a derived cancellation signal.
// Keep the retry allowance scoped to that job, including across parallel branches.
export const runningJob = new AsyncLocalStorage<{
  job: Job;
  online: () => boolean;
  progress: (step: string) => void;
  check: () => void;
}>();

export function serviceKey(settings: Settings) {
  const {
    asrMode,
    asrUrl,
    baseUrl,
    model,
    visionModel,
    consent,
    visualConsent,
    thinkingMode,
    contextBudget,
    maxOutputTokens,
  } = settings;
  return JSON.stringify([
    asrMode,
    asrUrl,
    baseUrl,
    model,
    visionModel,
    consent,
    visualConsent,
    thinkingMode,
    contextBudget,
    maxOutputTokens,
  ]);
}

export class ServiceFailure extends Error {
  constructor(
    message: string,
    readonly response?: Response,
  ) {
    super(message);
  }
}

function backoff(error: unknown, attempt: number) {
  const delay = [1000, 3000][attempt];
  if (delay === undefined) return;
  if (error instanceof ServiceFailure) {
    if (!error.response) return delay;
    if (![408, 429, 500, 502, 503, 504].includes(error.response.status)) return;
    const retryAfter = error.response.headers.get("retry-after");
    if (!retryAfter) return delay;
    const ms = /^\d+$/.test(retryAfter)
      ? Number(retryAfter) * 1000
      : Date.parse(retryAfter) - Date.now();
    // Never retry sooner than requested. Long outages leave a resumable job.
    if (ms > 120000) return;
    return Number.isFinite(ms) ? Math.max(ms, delay) : delay;
  }
  if (error instanceof Error && error.name === "TimeoutError") return delay;
  if (
    error instanceof TypeError &&
    /^(fetch failed|terminated)$/i.test(error.message)
  ) {
    const cause = error.cause as
      { code?: string; message?: string } | undefined;
    if (
      !cause ||
      /^(EAI_AGAIN|ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|EPIPE|UND_ERR_(CONNECT_TIMEOUT|SOCKET|HEADERS_TIMEOUT|BODY_TIMEOUT))$/.test(
        cause.code ?? "",
      )
    )
      return delay;
  }
}

export function isServiceFailure(error: unknown): error is Error {
  return (
    error instanceof ServiceFailure ||
    (error instanceof Error && backoff(error, 0) !== undefined)
  );
}

export async function withConnectionRecovery<T>(
  request: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const active = runningJob.getStore();
  if (!active) return request();
  const { job, progress } = active;
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    try {
      return await request();
    } catch (error) {
      signal?.throwIfAborted();
      const ms = backoff(error, attempt);
      if (ms === undefined || (job.connectionRetries ?? 0) >= 8) throw error;
      job.connectionRetries = (job.connectionRetries ?? 0) + 1;
      const step = job.step;
      progress("正在自动恢复服务连接");
      await wait(ms, undefined, { signal });
      // OS network status is only a hint: a LAN service may still be reachable.
      if (!active.online() && !(error instanceof ServiceFailure)) {
        progress("正在等待网络恢复");
        for (let i = 0; i < 12 && !active.online(); i++) {
          await wait(5000, undefined, { signal });
          active.check();
        }
      }
      active.check();
      progress(step);
    }
  }
}
