import { localizeMessage, t } from "./i18n";
import React, { useEffect, useRef, useState } from "react";
import type { Bridge, CaptureSource } from "../shared/types";
import type { GuardSettings } from "../shared/recording-guard";
export interface RecordOptions {
  screen: boolean;
  sourceId: string;
  sourceName: string;
  deviceId: string;
  microphone: boolean;
  system: boolean;
}

export function RecordPanel({
  api,
  preferences,
  onPrepare,
  reset,
  levels,
  start,
}: {
  api: Bridge;
  preferences: GuardSettings;
  onPrepare: (options: RecordOptions) => Promise<MediaStream | undefined>;
  reset: () => Promise<void>;
  levels: number[];
  start: (autoStop: boolean) => Promise<void>;
}) {
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [options, setOptions] = useState<RecordOptions>({
    screen: false,
    sourceId: "",
    sourceName: "",
    deviceId: "",
    microphone: true,
    system: true,
  });
  const [sources, setSources] = useState<CaptureSource[]>([]);
  const [override, setOverride] = useState<boolean>();
  const speechReminder =
    preferences.silence && (options.microphone || options.system);
  const micOnly = speechReminder && options.microphone && !options.system;
  const autoStop = override ?? (preferences.autoStop && !micOnly);
  const callReminder = preferences.callDetection;
  const [ready, setReady] = useState(false);
  const [pending, setPending] = useState<"sources" | "preview" | "start">();
  const busy = !!pending;
  const disabled = busy || (options.screen && !options.sourceId);
  const [error, setError] = useState("");
  const [preview, setPreview] = useState<MediaStream>();
  const video = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    void navigator.mediaDevices
      .enumerateDevices()
      .then((d) => setDevices(d.filter((d) => d.kind === "audioinput")))
      .catch((e) => setError(e.message));
  }, []);
  useEffect(() => {
    if (video.current) {
      video.current.srcObject = preview ?? null;
      if (preview) void video.current.play().catch(() => {});
    }
  }, [preview]);
  const endPreview = () => {
    setReady(false);
    setPreview(undefined);
    void reset().catch((e) => setError(e.message));
  };
  const update = (changes: Partial<RecordOptions>) => {
    if (ready) endPreview();
    setError("");
    setOptions((o) => ({ ...o, ...changes }));
  };
  const loadSources = async () => {
    setPending("sources");
    setError("");
    try {
      const list: CaptureSource[] = await api.invoke({ op: "screen.sources" });
      setSources(list);
      if (options.sourceId && !list.some((s) => s.id === options.sourceId))
        update({ sourceId: "", sourceName: "" });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setPending(undefined);
    }
  };
  const prepare = async (action: "preview" | "start") => {
    setPending(action);
    setError("");
    try {
      const stream = ready ? preview : await onPrepare(options);
      if (action === "start") await start(autoStop);
      else {
        setPreview(stream);
        setReady(true);
      }
    } catch (e) {
      setReady(false);
      setPreview(undefined);
      setError((e as Error).message);
    } finally {
      setPending(undefined);
    }
  };
  return (
    <>
      <h2>{options.screen ? t("准备录屏") : t("准备录音")}</h2>
      <label>
        {t("录制内容")}
        <select
          aria-label={t("录制内容")}
          disabled={busy}
          value={options.screen ? "screen" : "audio"}
          onChange={(e) => {
            const screen = e.target.value === "screen";
            update({ screen, microphone: true });
            if (screen) void loadSources();
          }}
        >
          <option value="audio">{t("仅录音")}</option>
          <option value="screen">{t("录音 + 屏幕")}</option>
        </select>
      </label>
      {options.screen && (
        <>
          <div className="capture-source-heading">
            <strong>{t("选择窗口或显示器")}</strong>
            <button disabled={busy} onClick={() => void loadSources()}>
              {t("刷新来源")}
            </button>
          </div>
          <div className="capture-sources">
            {sources.map((source) => (
              <button
                className={`capture-source ${options.sourceId === source.id ? "selected" : ""}`}
                key={source.id}
                aria-pressed={options.sourceId === source.id}
                disabled={busy}
                onClick={() => {
                  if (source.id !== options.sourceId)
                    update({ sourceId: source.id, sourceName: source.name });
                }}
              >
                <img src={source.thumbnail} alt="" />
                <span>
                  {source.kind === "screen" ? t("显示器") : t("窗口")} ·{" "}
                  {source.name}
                </span>
              </button>
            ))}
          </div>
          {options.sourceName && (
            <p className="muted">
              {t("录制来源：")}
              {options.sourceName}
            </p>
          )}
          {preview && (
            <video
              className="capture-preview"
              ref={video}
              muted
              playsInline
              aria-label={t("录屏预览")}
            />
          )}
          <label className="checkbox">
            <input
              type="checkbox"
              checked={options.microphone}
              disabled={busy}
              onChange={(e) => update({ microphone: e.target.checked })}
            />
            {t("录制麦克风")}
          </label>
        </>
      )}
      {options.microphone && (
        <label>
          {t("麦克风")}
          <select
            disabled={busy}
            value={options.deviceId}
            onChange={(e) => update({ deviceId: e.target.value })}
          >
            <option value="">{t("系统默认麦克风")}</option>
            {devices.map((d, i) => (
              <option key={d.deviceId || i} value={d.deviceId}>
                {d.label || t("麦克风 {p0}", { p0: i + 1 })}
              </option>
            ))}
          </select>
        </label>
      )}
      <label className="checkbox">
        <input
          type="checkbox"
          checked={options.system}
          disabled={busy}
          onChange={(e) => update({ system: e.target.checked })}
        />
        {t("同时录制系统声音")}
      </label>
      {options.screen && (
        <p className="muted">
          {t(
            "系统声音会包含电脑播放的其他声音，选择窗口不会隔离该窗口的声音。录像保存在本机，生成图文分析时才按服务设置发送画面。",
          )}
        </p>
      )}
      {ready &&
        [
          options.microphone && t("麦克风"),
          options.system && t("系统声音"),
        ].map(
          (name, i) =>
            name && (
              <div className="level" key={name}>
                <span>{name}</span>
                <meter min={0} max={1} value={levels[i]} />
                <small>{Math.round(levels[i] * 100)}%</small>
              </div>
            ),
        )}
      {options.screen && options.sourceId.startsWith("window:") && (
        <p className="muted">{t("所选录屏窗口关闭时会结束并保存录像。")}</p>
      )}
      {(speechReminder || callReminder) && (
        <div className="guard-preview">
          <label className="checkbox">
            <input
              type="checkbox"
              checked={autoStop}
              disabled={busy}
              onChange={(event) => setOverride(event.target.checked)}
            />
            {t("本次允许自动结束并保存")}
          </label>
          {micOnly && (
            <small>
              {t("仅录麦克风时，耳机里的远端发言可能无法被检测到。")}
            </small>
          )}
          {autoStop ? (
            <>
              {speechReminder && (
                <small>
                  {t(
                    "连续 {p0} 分钟未检测到人声后提醒，{p1} 秒内无响应将自动保存。",
                    {
                      p0: preferences.quietMinutes,
                      p1: preferences.countdownSeconds,
                    },
                  )}
                </small>
              )}
              {callReminder && (
                <small>
                  {t("通话可能结束时提醒，30 秒内无响应将自动保存。")}
                </small>
              )}
            </>
          ) : (
            <small>{t("本次仅提醒，不会因无人响应自动停止。")}</small>
          )}
        </div>
      )}
      <div className="record-actions">
        {error && (
          <p role="alert" className="error-text">
            {localizeMessage(error)}
          </p>
        )}
        <div className="dialog-actions">
          <button
            disabled={disabled}
            onClick={() => (ready ? endPreview() : void prepare("preview"))}
          >
            {pending === "preview"
              ? t("正在请求设备权限…")
              : ready
                ? t("结束预览")
                : options.screen
                  ? t("预览画面")
                  : t("测试音量")}
          </button>
          <button
            className="primary"
            disabled={disabled}
            onClick={() => void prepare("start")}
          >
            {pending === "start"
              ? t("正在启动录制…")
              : options.screen
                ? t("● 开始录屏")
                : t("● 开始录音")}
          </button>
        </div>
      </div>
    </>
  );
}
