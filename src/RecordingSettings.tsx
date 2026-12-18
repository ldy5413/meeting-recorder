import { useState } from "react";
import { guardDefaults, type GuardSettings } from "../shared/recording-guard";
import type { Request, State } from "../shared/types";
import { t } from "./i18n";

export function RecordingSettings({
  state,
  run,
}: {
  state: State;
  run: (request: Request) => Promise<unknown>;
}) {
  const [saving, setSaving] = useState(false);
  const settings = state.settings.recordingGuard ?? guardDefaults;
  const change = (patch: Partial<GuardSettings>) => {
    setSaving(true);
    void run({
      op: "settings.save",
      settings: {
        ...state.settings,
        recordingGuard: { ...settings, ...patch },
      },
    })
      .catch(() => {})
      .finally(() => setSaving(false));
  };
  const row = (
    key: Exclude<keyof GuardSettings, "quietMinutes" | "countdownSeconds">,
    label: string,
    help: string,
    disabled = false,
  ) => (
    <label className="checkbox guard-row">
      <input
        type="checkbox"
        checked={settings[key]}
        aria-label={label}
        disabled={saving || disabled}
        onChange={(e) => change({ [key]: e.target.checked })}
      />
      <span>
        <strong>{label}</strong>
        <small>{help}</small>
      </span>
    </label>
  );
  const duration = (
    key: "quietMinutes" | "countdownSeconds",
    label: string,
    choices: number[],
  ) => (
    <label>
      {label}
      <select
        aria-label={label}
        value={settings[key]}
        disabled={saving}
        onChange={(e) => change({ [key]: Number(e.target.value) })}
      >
        {[...new Set([...choices, settings[key]])]
          .sort((a, b) => a - b)
          .map((value) => (
            <option key={value} value={value}>
              {t(key === "quietMinutes" ? "{p0} 分钟" : "{p0} 秒", {
                p0: value,
              })}
            </option>
          ))}
      </select>
    </label>
  );
  return (
    <section className="settings-section guard-settings">
      <h2>{t("录制与防忘停")}</h2>
      <p>{t("设置会自动保存，从下次录制起生效。")}</p>
      {row(
        "mini",
        t("录制时显示悬浮窗"),
        t("可拖动、暂停或结束录制。关闭悬浮窗后，散会提醒仍会弹出。"),
      )}
      {row(
        "longReminder",
        t("录制每满两小时提醒一次"),
        t("仅提醒，暂停时间不计入录制时长。"),
      )}
      {row(
        "silence",
        t("长时间无人讲话时提醒"),
        t("在本机检测已录制音轨中的人声。没有音轨时不检测。"),
      )}
      {settings.silence && (
        <div className="form-grid guard-times">
          {duration(
            "quietMinutes",
            t("无人讲话时长"),
            [1, 3, 5, 10, 15, 20, 30, 60],
          )}
          {settings.autoStop &&
            duration(
              "countdownSeconds",
              t("无人讲话倒计时"),
              [15, 30, 60, 90, 120, 180, 300],
            )}
        </div>
      )}
      {row(
        "callDetection",
        t("检测会议通话结束（实验性）"),
        t(
          "仅适用于 Windows 桌面版 Teams、企业微信和腾讯会议。根据通话音频活动判断，可能漏报或误报。",
        ),
        !state.supportsCallDetection,
      )}
      {row(
        "autoStop",
        t("无人响应时自动结束并保存"),
        t(
          "检测到人声或点击「继续录制」可取消倒计时。通话结束提醒固定倒计时 30 秒。",
        ),
        !settings.silence && !settings.callDetection,
      )}
      <p className="muted">{t("所选录屏窗口关闭时会结束并保存录像。")}</p>
    </section>
  );
}
