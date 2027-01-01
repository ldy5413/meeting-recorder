import { spawn } from "node:child_process";
import { join } from "node:path";
import { createInterface } from "node:readline";

// No device access until main has resolved trusted application resources.
let executable = "";
let synthetic = false;
export function configureNative(resources: string, packaged: boolean) {
  if (process.platform !== "win32") return;
  synthetic =
    !packaged &&
    !!process.env.MEETING_DATA_DIR &&
    process.env.MEETING_NATIVE_TEST === "1";
  const browserFixture =
    !packaged &&
    !!process.env.MEETING_DATA_DIR &&
    process.env.MEETING_BROWSER_FIXTURE === "1";
  executable =
    browserFixture && !synthetic ? "" : join(resources, "meeting-capture.exe");
}
export function useNativeCapture() {
  return !!executable;
}
export function syntheticCapture() {
  return synthetic;
}

// Separate probe lifetimes: a slow COM query or JPEG must not delay an exclusion check.
function probe() {
  const child = spawn(executable, ["--probe"], {
    windowsHide: true,
    stdio: ["pipe", "pipe", "ignore"],
  });
  const lines = createInterface({ input: child.stdout });
  let pending:
    | { resolve: (v: unknown) => void; reject: (error: Error) => void }
    | undefined;
  let timer: ReturnType<typeof setTimeout>;
  function close() {
    clearTimeout(timer);
    child.kill();
    pending?.reject(new Error("Windows 采集助手不可用"));
    pending = undefined;
  }
  child.on("error", close);
  child.stdin.on("error", close);
  lines.on("error", close);
  child.once("close", close);
  lines.on("line", (line) => {
    if (!pending) return;
    try {
      const response = JSON.parse(line);
      if (!Object.hasOwn(response, "value")) {
        const message =
          response.error === "mapping"
            ? "显示器映射已变化，跳过本次截图"
            : response.error === "redaction"
              ? "截图遮罩无法匹配显示器"
              : response.error === "capture"
                ? "Windows 屏幕采集失败"
                : undefined;
        if (message) {
          pending.reject(new Error(message));
          pending = undefined;
        }
        return close();
      }
      clearTimeout(timer);
      // Release the COM thread when its watcher stops, without respawning
      // between the usual two- and five-second samples.
      timer = setTimeout(close, 15000);
      timer.unref();
      pending.resolve(response.value);
      pending = undefined;
    } catch {
      close();
    }
  });
  return {
    child,
    close,
    read: (message: string, timeout: number) =>
      new Promise<unknown>((resolve, reject) => {
        clearTimeout(timer);
        pending = { resolve, reject };
        timer = setTimeout(close, timeout);
        child.stdin.write(message + "\n");
      }),
  };
}
const probes = new Map<string, ReturnType<typeof probe>>();
const active = new Map<string, Promise<unknown>>();
export function closeProbes() {
  for (const worker of probes.values()) worker.close();
  probes.clear();
}
export function nativeRequest(
  op: "calls" | "foreground" | "screens" | "monitors",
  payload?: object,
): Promise<unknown> {
  if (!executable || synthetic)
    return Promise.resolve(
      op === "calls"
        ? "-"
        : op === "foreground"
          ? { process: "fixture", title: "fixture" }
          : [],
    );
  const busy = active.get(op);
  if (busy) {
    // A post-capture privacy check must never inherit a pre-capture title.
    if (op === "foreground") return busy.then(() => nativeRequest(op));
    return op === "screens" || op === "monitors"
      ? Promise.reject(new Error("截图尚未完成"))
      : busy;
  }
  let proc = probes.get(op);
  if (!proc || proc.child.killed || proc.child.exitCode !== null) {
    proc = probe();
    probes.set(op, proc);
  }
  const worker = proc;
  const task = worker
    .read(
      JSON.stringify({ op, ...payload }),
      op === "foreground" ? 1500 : 10000,
    )
    .finally(() => {
      active.delete(op);
      if (op === "screens" || op === "monitors") worker.close();
    });
  active.set(op, task);
  return task;
}

// A rounded DIP rectangle cannot be converted back to exact physical pixels.
// Match in logical space, but send the original Win32 bounds to GDI.
export function mapDisplays(
  sources: Pick<Electron.DesktopCapturerSource, "id" | "name" | "display_id">[],
  connected: Pick<Electron.Display, "id" | "bounds">[],
  physical: Electron.Rectangle[],
  toDip: (rect: Electron.Rectangle) => Electron.Rectangle,
) {
  const changed = new Error("显示器已变更，跳过本次截图");
  if (
    !sources.length ||
    sources.length !== connected.length ||
    sources.length !== physical.length
  )
    throw changed;
  const logical = physical.map(toDip);
  const used = new Set<number>();
  return sources.map(({ id, name, display_id }) => {
    const display = connected.find((d) => String(d.id) === display_id);
    if (!display) throw changed;
    const b = display.bounds;
    const matches = logical.flatMap((r, i) =>
      r.x === b.x && r.y === b.y && r.width === b.width && r.height === b.height
        ? [i]
        : [],
    );
    const index = matches[0];
    if (matches.length !== 1 || used.has(index)) throw changed;
    used.add(index);
    return { id, name, ...physical[index] };
  });
}

// libuv's Windows hrtime uses QueryPerformanceCounter, as do WASAPI timestamps.
export const captureNow = () => Number(process.hrtime.bigint()) / 1e6;

const audioErrors: Record<number, string> = {
  10: "Windows 默认音频设备已切换",
  11: "麦克风音频读取失败",
  12: "系统声音读取失败",
  13: "音频采集时钟或设备缓冲区超限",
  14: "音频传输积压超限",
  15: "无法检查 Windows 默认音频设备",
  16: "无法启动 Windows 音频设备",
  17: "麦克风音频数据持续中断",
  18: "音频设备时间戳异常",
  19: "无法启动 Windows 默认麦克风，请检查输入设备和麦克风权限",
  20: "无法采集系统声音，请检查 Windows 默认播放设备",
};

// Ready (1), then PCM16LE packets: type (2/3), u32 samples per track,
// one ambient mix or three meeting tracks, u64 QPC timestamp in 100 ns units.
export function openPcm(
  mode: "meeting" | "ambient",
  onBlock: (
    mic: Buffer,
    system: Buffer,
    speech: boolean,
    mixed: Buffer,
    startedAt: number,
  ) => void,
) {
  if (!executable) throw new Error("未配置 Windows 采集助手");
  const child = spawn(executable, [`--${synthetic ? "test-" : ""}${mode}`], {
    windowsHide: true,
    stdio: ["pipe", "pipe", "ignore"],
  });
  let started = false,
    stopping = false,
    failed: Error | undefined;
  let buffer: Buffer = Buffer.alloc(0);
  let readyOk!: () => void, readyFail!: (e: Error) => void;
  const ready = new Promise<void>((ok, fail) => {
    readyOk = ok;
    readyFail = fail;
  });
  const fail = (e: Error) => {
    failed ??= e;
    child.kill();
  };
  const timeout = () => fail(new Error("Windows 采集助手超时"));
  let timer = setTimeout(timeout, 10000);
  const done = new Promise<void>((resolve, reject) => {
    child.on("error", fail);
    child.stdin.on("error", fail);
    child.stdout.on("error", fail);
    child.once("close", (code) => {
      clearTimeout(timer);
      if (!failed && started && stopping && code === 0 && !buffer.length)
        return resolve();
      const error =
        failed ??
        new Error(
          audioErrors[code ?? -1] ??
            "Windows 采集助手中断，请检查默认麦克风和扬声器",
        );
      readyFail(error);
      reject(error);
    });
  });
  child.stdout.on("data", (chunk: Buffer) => {
    if (failed) return;
    try {
      if (!stopping) timer.refresh();
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
      if (!started) {
        if (buffer[0] !== 1) throw new Error("采集助手启动失败");
        buffer = buffer.subarray(1);
        started = true;
        readyOk();
      }
      while (buffer.length >= 5) {
        const kind = buffer[0],
          bytes = buffer.readUInt32LE(1) * 2;
        if ((kind !== 2 && kind !== 3) || !bytes || bytes > 96000)
          throw new Error("无效音频数据块");
        const end = 5 + bytes * (mode === "meeting" ? 3 : 1);
        if (buffer.length < end + 8) break;
        const mixed = buffer.subarray(end - bytes, end);
        onBlock(
          buffer.subarray(5, 5 + bytes),
          buffer.subarray(5 + bytes, Math.min(end, 5 + 2 * bytes)),
          kind === 3,
          mixed,
          Number(buffer.readBigUInt64LE(end)) / 10000,
        );
        buffer = buffer.subarray(end + 8);
      }
    } catch (error) {
      fail(error as Error);
    }
  });
  return {
    ready,
    done,
    abort: () => fail(new Error("采集已取消")),
    stop: () => {
      if (!stopping && !failed) {
        stopping = true;
        clearTimeout(timer);
        timer = setTimeout(timeout, 2500);
        child.stdin.end("stop\n");
      }
      return done;
    },
  };
}
