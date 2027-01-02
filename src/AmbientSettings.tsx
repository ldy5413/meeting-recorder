import { useEffect, useState } from "react";
import {
  ambientDefaults,
  type AmbientDailySummary,
  type AmbientSettings,
  type AmbientSummary,
} from "../shared/ambient";
import type { Request, State } from "../shared/types";
import { localizeMessage, t, uiLocale } from "./i18n";

const english: Record<string, string> = {
  配置已保存: "Configuration saved",
  全天工作记录: "Ambient work log",
  允许启动全天工作记录: "Allow ambient work logging",
  "我了解全天记录会采集麦克风、系统声音和所有显示器截图，并允许保存这些数据。":
    "I understand that ambient logging captures microphone audio, system audio, and screenshots from every display, and I allow this data to be saved.",
  "截图间隔（秒）": "Screenshot interval (seconds)",
  原始数据保留天数: "Raw data retention (days)",
  工作日开始时间: "Workday start",
  工作日结束时间: "Workday end",
  "保存目录（可填已挂载的网络目录）":
    "Storage directory (local or mounted network path)",
  "留空使用会议库下的 ambient 目录":
    "Leave empty to use the ambient folder in the meeting library",
  排除的应用或窗口: "Excluded applications or windows",
  "每行一个规则，例如：1Password | 或 私人聊天":
    "One rule per line, for example 1Password | or Private Chat",
  "命中规则时暂停音频和截图保存，只保留极简的暂停时间线。":
    "Matching rules pause audio and screenshot storage while keeping a minimal pause event.",
  "截图遮蔽区域（JSON）": "Screenshot redaction regions (JSON)",
  "遮蔽区域 JSON 格式无效": "The redaction region JSON is invalid",
  "坐标使用 0 到 1 的比例。遮蔽会在截图写入磁盘前完成。":
    "Coordinates use proportions from 0 to 1. Redaction happens before screenshots are written to disk.",
  开始全天记录: "Start ambient recording",
  恢复记录: "Resume recording",
  暂停记录: "Pause recording",
  结束全天记录: "Stop ambient recording",
  "当前状态：": "Current status: ",
  当前窗口: "Active window",
  本次采集摘要: "Current capture summary",
  已运行: "Elapsed: ",
  音频片段: "Audio clips: ",
  截图: "Screenshots: ",
  环境转写: "Ambient transcripts: ",
  数据量: "Data size: ",
  最近音频: "Last audio: ",
  最近截图: "Last screenshot: ",
  暂无: "None yet",
  "此处仅提取通话最后 2 分钟，并结束全天采集。如需完整时段，请在全天工作台点击会议候选。":
    "This saves only the last two minutes of the call and stops capture. For the full range, select the candidate in the work log.",
  结束采集并提取片段: "Stop capture and save excerpt",
  忽略候选: "Ignore candidate",
  每日总结: "Daily summary",
  启用定时每日总结: "Enable scheduled daily summary",
  "锁屏立即暂停；无本机输入 5 分钟后暂停，恢复操作后继续。双向通话期间不因空闲暂停。":
    "Capture pauses on lock or after 5 minutes without input and resumes on activity. Two-way calls are exempt from the idle timer.",
  "在本地日历保存窗口标题（可能包含文档名或聊天内容）":
    "Save window titles in the local calendar (may include document names or chat text)",
  "手动生成事件摘要时，允许发送已保存的窗口标题（可能包含私人信息）":
    "Allow saved window titles (may contain private information) when manually generating event summaries",
  "手动生成事件摘要时，允许发送环境转写摘录":
    "Allow ambient transcript excerpts when manually generating event summaries",
  允许手动及定时日报向分析服务发送环境转写摘录:
    "Allow manual and scheduled summaries to send ambient transcript excerpts to the analysis service",
  "空闲，采集已暂停": "Idle · capture paused",
  已锁屏: "Screen locked",
  已排除: "Excluded",
  手动暂停: "Paused manually",
  每日总结时间: "Daily summary time",
  生成今天的总结: "Generate today’s summary",
  总结已生成: "Summary generated",
  完成事项: "Accomplishments",
  限制: "Limitations",
  启用环境音频自动转写: "Enable automatic ambient audio transcription",
  我同意将新录制的含人声片段自动上传到远程转写服务:
    "I agree to automatically upload new clips containing speech to the remote transcription service",
  "勾选后，远程服务会收到含人声的麦克风和系统音频片段，不含截图或窗口标题。不会自动补传历史录音，远程失败时不会改用本地转写。":
    "When enabled, the service receives microphone and system audio clips containing speech, without screenshots or window titles. Older recordings are never uploaded automatically. Remote failures do not trigger local transcription.",
  "请先在“服务与权限”配置远程转写并允许发送数据。":
    "Configure remote transcription and allow data sharing under Services and permissions first.",
  "转写地址已更改，上传已暂停。请取消勾选后重新确认新地址。":
    "The service address changed. Uploads are paused. Uncheck this option and confirm the new address.",
  "设置主要影响开启后的新片段；应用恢复时会补扫尚未入队的人声片段。":
    "This setting primarily applies to new clips; on recovery, speech clips that were never queued are scanned and queued.",
  环境转写语言: "Ambient transcription language",
  中文: "Chinese",
  英文: "English",
  转写推理: "Transcription inference",
  "自动（当前安装包回退 CPU）": "Auto (current package falls back to CPU)",
  "仅 CPU": "CPU only",
};
const text = (value: string) =>
  uiLocale() === "en" ? (english[value] ?? value) : value;

type Run = (request: Request) => Promise<unknown>;

function formatRules(settings: AmbientSettings) {
  return settings.excludedWindows
    .map((rule) => [rule.process, rule.title].filter(Boolean).join(" | "))
    .join("\n");
}
function formatRegions(settings: AmbientSettings) {
  return JSON.stringify(settings.redactedRegions, null, 2);
}
function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
}
function formatDate(value: string | null) {
  return value ? new Date(value).toLocaleTimeString() : "暂无";
}
function formatElapsed(startedAt: string | null, now: number) {
  if (!startedAt) return "00:00";
  const seconds = Math.max(0, Math.floor((now - Date.parse(startedAt)) / 1000));
  return `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
}

function CaptureErrors({ run }: { run: Run }) {
  const today = new Date().toLocaleDateString("sv-SE");
  const [day, setDay] = useState<string>();
  const date = day ?? today;
  const [open, setOpen] = useState(false);
  type CaptureError = { at: string; detail?: string };
  const [errors, setErrors] = useState<CaptureError[] | null>();
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setErrors(undefined);
    const load = async () => {
      try {
        const rows = await run({ op: "ambient.errors.get", date });
        if (!cancelled) setErrors(rows as CaptureError[]);
      } catch {
        if (!cancelled) setErrors(null);
      }
    };
    void load();
    const timer = date === today ? setInterval(load, 30000) : undefined;
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [open, date, today]);
  const groups = new Map<string, string[]>();
  for (const { at, detail } of errors ?? []) {
    const reason = detail ? localizeMessage(detail) : t("采集异常");
    if (!groups.has(reason)) groups.set(reason, []);
    groups.get(reason)!.push(new Date(at).toTimeString().slice(0, 8));
  }
  return (
    <details
      className="ambient-errors"
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary>{t("采集异常统计")}</summary>
      <div className="service-heading">
        <input
          type="date"
          aria-label={t("日期")}
          max={today}
          value={date}
          onChange={(e) =>
            setDay(
              e.target.value && e.target.value !== today
                ? e.target.value
                : undefined,
            )
          }
        />
        {errors && <strong>{t("共 {p0} 次", { p0: errors.length })}</strong>}
      </div>
      {errors === undefined ? (
        <p>{t("加载中")}</p>
      ) : errors === null ? (
        <p role="alert">{t("无法读取采集异常记录")}</p>
      ) : errors.length === 0 ? (
        <p className="muted">{t("当天没有采集异常")}</p>
      ) : (
        [...groups].map(([reason, times]) => (
          <div key={reason}>
            <strong>
              {reason} · {t("{p0} 次", { p0: times.length })}
            </strong>
            <p className="muted">{times.join(" · ")}</p>
          </div>
        ))
      )}
    </details>
  );
}

export function AmbientSettingsPanel({
  state,
  run,
}: {
  state: State;
  run: Run;
}) {
  const current = { ...ambientDefaults, ...(state.settings.ambient ?? {}) };
  const [draft, setDraft] = useState(current);
  const [rules, setRules] = useState(formatRules(current));
  const [regions, setRegions] = useState(formatRegions(current));
  const [message, setMessage] = useState("");
  const [saving, setSaving] = useState(false);
  const [dailySummary, setDailySummary] = useState<AmbientDailySummary | null>(
    null,
  );
  const [summary, setSummary] = useState<AmbientSummary>({
    sessionId: null,
    audioClipCount: 0,
    screenshotCount: 0,
    transcriptCount: 0,
    totalBytes: 0,
    lastAudioAt: null,
    lastScreenshotAt: null,
  });
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const next = { ...ambientDefaults, ...(state.settings.ambient ?? {}) };
    setDraft(next);
    setRules(formatRules(next));
    setRegions(formatRegions(next));
  }, [JSON.stringify(state.settings.ambient)]);
  useEffect(() => {
    void run({ op: "ambient.dailySummary.get" })
      .then((value) => setDailySummary((value as AmbientDailySummary) ?? null))
      .catch(() => {});
    let cancelled = false;
    const poll = async () => {
      try {
        const value = (await run({ op: "ambient.summary" })) as AmbientSummary;
        if (!cancelled) setSummary(value);
      } catch {
        // The ambient panel can remain usable if the summary query is unavailable.
      }
    };
    void poll();
    const timer = setInterval(() => {
      setNow(Date.now());
      void poll();
    }, 1000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, []);
  const save = async (next: AmbientSettings) => {
    setSaving(true);
    setMessage("");
    try {
      await run({
        op: "settings.save",
        settings: { ...state.settings, ambient: next },
      });
      setDraft(next);
      setMessage(text("配置已保存"));
    } catch (error) {
      setDraft(current);
      setMessage((error as Error).message);
    } finally {
      setSaving(false);
    }
  };
  const update = (patch: Partial<AmbientSettings>) => {
    const next = { ...draft, ...patch };
    setDraft(next);
    void save(next);
  };
  const status = state.ambient?.status ?? "off";
  const active = status !== "off" && status !== "error";
  const { asrMode, asrUrl, asrProtocol, asrModel, consent } = state.settings;
  const remoteReady =
    asrMode === "remote" &&
    consent &&
    (asrProtocol !== "openai" || !!asrModel?.trim());

  const statusText = state.ambient?.resumeAfterMeeting
    ? t("会议结束后自动恢复")
    : {
        off: t("采集已停止"),
        starting: t("等待设备"),
        recording: t("正在采集"),
        stopping: t("正在停止"),
        error: t("采集异常"),
        idle: text("空闲，采集已暂停"),
        locked: text("已锁屏"),
        excluded: text("已排除"),
        paused: text("手动暂停"),
      }[status];
  return (
    <section className="settings-section ambient-settings">
      <h2>{text("全天工作记录")}</h2>
      <p>
        {t(
          "非会议时间，分段保存麦克风和系统声音，定时截取所有显示器的画面。设置会自动保存。",
        )}
      </p>
      <label className="checkbox">
        <input
          type="checkbox"
          checked={draft.enabled}
          disabled={saving || active}
          onChange={(event) => update({ enabled: event.target.checked })}
        />
        {text("允许启动全天工作记录")}
      </label>
      <label className="checkbox">
        <input
          type="checkbox"
          checked={draft.consent}
          disabled={saving || active}
          onChange={(event) => update({ consent: event.target.checked })}
        />
        {text(
          "我了解全天记录会采集麦克风、系统声音和所有显示器截图，并允许保存这些数据。",
        )}
      </label>
      <p className="muted">
        {text(
          "锁屏立即暂停；无本机输入 5 分钟后暂停，恢复操作后继续。双向通话期间不因空闲暂停。",
        )}
      </p>

      {active && (
        <p className="muted">{t("结束全天记录后可修改灰色的采集选项。")}</p>
      )}
      {state.ambientCandidate &&
        ["candidate", "ended"].includes(state.ambientCandidate.status) && (
          <section className="ambient-candidate" role="alert">
            <h3>{t("检测到双向通话")}</h3>
            <p>
              {text(
                "此处仅提取通话最后 2 分钟，并结束全天采集。如需完整时段，请在全天工作台点击会议候选。",
              )}
            </p>
            <div className="form-footer">
              <button
                className="primary"
                disabled={state.ambient?.meetingActive}
                onClick={() =>
                  void run({ op: "ambient.candidate.confirm" }).catch(() => {})
                }
              >
                {text("结束采集并提取片段")}
              </button>
              <button
                onClick={() => void run({ op: "ambient.candidate.ignore" })}
              >
                {text("忽略候选")}
              </button>
            </div>
          </section>
        )}

      <details className="ambient-summary">
        <summary>
          {text("本次采集摘要")}
          <small>
            {active
              ? `${text("已运行")} ${formatElapsed(state.ambient?.startedAt ?? null, now)}`
              : statusText}
          </small>
        </summary>
        <div className="form-grid">
          <span>
            {text("音频片段")}
            {summary.audioClipCount}
          </span>
          <span>
            {text("截图")}
            {summary.screenshotCount}
          </span>
          <span>
            {text("环境转写")}
            {summary.transcriptCount}
          </span>
          <span>
            {text("数据量")}
            {formatBytes(summary.totalBytes)}
          </span>
          <span>
            {text("最近音频")}
            {text(formatDate(summary.lastAudioAt))}
          </span>
          <span>
            {text("最近截图")}
            {text(formatDate(summary.lastScreenshotAt))}
          </span>
          {state.ambient?.activeWindow && (
            <span>
              {text("当前窗口")}
              {state.ambient.activeWindow.process} ·{" "}
              {state.ambient.activeWindow.title}
            </span>
          )}
        </div>
      </details>
      <CaptureErrors run={run} />
      <section className="service-group">
        <h3>{t("记录与存储")}</h3>
        <div className="service-fields">
          <label>
            {text("工作日开始时间")}
            <input
              type="time"
              value={draft.workStart}
              disabled={saving || active}
              onChange={(event) =>
                setDraft({ ...draft, workStart: event.target.value })
              }
              onBlur={() => void save(draft)}
            />
          </label>
          <label>
            {text("工作日结束时间")}
            <input
              type="time"
              value={draft.workEnd}
              disabled={saving || active}
              onChange={(event) =>
                setDraft({ ...draft, workEnd: event.target.value })
              }
              onBlur={() => void save(draft)}
            />
          </label>
          <label>
            {text("截图间隔（秒）")}
            <input
              type="number"
              min={30}
              max={3600}
              value={draft.screenshotIntervalSeconds}
              disabled={saving || active}
              onChange={(event) =>
                setDraft({
                  ...draft,
                  screenshotIntervalSeconds: Number(event.target.value),
                })
              }
              onBlur={() => void save(draft)}
            />
          </label>
          <label>
            {text("原始数据保留天数")}
            <input
              type="number"
              min={1}
              max={90}
              value={draft.retentionDays}
              disabled={saving || active}
              onChange={(event) =>
                setDraft({
                  ...draft,
                  retentionDays: Number(event.target.value),
                })
              }
              onBlur={() => void save(draft)}
            />
          </label>
          <label className="full">
            {text("保存目录（可填已挂载的网络目录）")}
            <input
              value={draft.storageDirectory}
              disabled={saving || active}
              placeholder={text("留空使用会议库下的 ambient 目录")}
              onChange={(event) =>
                setDraft({ ...draft, storageDirectory: event.target.value })
              }
              onBlur={() => void save(draft)}
            />
          </label>
        </div>
      </section>
      <section className="service-group">
        <h3>{t("隐私与排除规则")}</h3>
        <label className="checkbox">
          <input
            type="checkbox"
            checked={draft.captureWindowTitles}
            disabled={saving}
            onChange={(e) => update({ captureWindowTitles: e.target.checked })}
          />
          {text("在本地日历保存窗口标题（可能包含文档名或聊天内容）")}
        </label>
        <label>
          {text("排除的应用或窗口")}
          <textarea
            rows={4}
            disabled={saving || active}
            value={rules}
            placeholder={text("每行一个规则，例如：1Password | 或 私人聊天")}
            onChange={(event) => setRules(event.target.value)}
            onBlur={() => {
              const excludedWindows = rules
                .split(/\r?\n/)
                .map((line) => line.trim())
                .filter(Boolean)
                .map((line) => {
                  const [process, title] = line
                    .split("|", 2)
                    .map((part) => part.trim());
                  return title ? { process, title } : { process };
                });
              void save({ ...draft, excludedWindows });
            }}
          />
          <small>
            {text("命中规则时暂停音频和截图保存，只保留极简的暂停时间线。")}
          </small>
        </label>
        <details>
          <summary>
            {t("设置截图遮蔽区域")}
            <small>JSON</small>
          </summary>
          <label>
            {text("截图遮蔽区域（JSON）")}
            <textarea
              rows={5}
              disabled={saving || active}
              value={regions}
              placeholder={text(
                '[{"displayId":"screen:1","x":0,"y":0,"width":0.2,"height":0.1}]',
              )}
              onChange={(event) => setRegions(event.target.value)}
              onBlur={() => {
                try {
                  const redactedRegions = JSON.parse(regions);
                  void save({ ...draft, redactedRegions });
                } catch {
                  setMessage(text("遮蔽区域 JSON 格式无效"));
                }
              }}
            />
            <small>
              {text("坐标使用 0 到 1 的比例。遮蔽会在截图写入磁盘前完成。")}
            </small>
          </label>
        </details>
      </section>
      <section className="service-group">
        <h3>{t("环境音频转写")}</h3>
        <label className="checkbox">
          <input
            type="checkbox"
            checked={draft.transcriptionEnabled}
            disabled={saving || active}
            onChange={(event) =>
              update({ transcriptionEnabled: event.target.checked })
            }
          />
          {text("启用环境音频自动转写")}
        </label>
        {draft.transcriptionEnabled && (
          <strong>
            {t("转写方式")} ·{" "}
            {draft.remoteAsrUrl
              ? t("外部转写服务")
              : `${t("内置本地转写")} (CPU)`}
          </strong>
        )}
        <label className="checkbox">
          <input
            type="checkbox"
            checked={!!draft.remoteAsrUrl}
            disabled={
              saving ||
              active ||
              (!draft.remoteAsrUrl &&
                (!draft.transcriptionEnabled || !remoteReady))
            }
            onChange={(event) =>
              update({
                remoteAsrUrl: event.target.checked ? asrUrl : undefined,
              })
            }
          />
          {text("我同意将新录制的含人声片段自动上传到远程转写服务")}
        </label>
        <p className="muted">
          {!remoteReady
            ? text("请先在“服务与权限”配置远程转写并允许发送数据。")
            : `${asrUrl} · ${asrProtocol === "openai" ? asrModel : "/jobs"}`}
          {draft.remoteAsrUrl && draft.remoteAsrUrl !== asrUrl && (
            <span role="alert">
              {text("转写地址已更改，上传已暂停。请取消勾选后重新确认新地址。")}
            </span>
          )}
        </p>
        {remoteReady && (
          <p className="muted">
            {text(
              "勾选后，远程服务会收到含人声的麦克风和系统音频片段，不含截图或窗口标题。不会自动补传历史录音，远程失败时不会改用本地转写。",
            )}
          </p>
        )}
        {!draft.remoteAsrUrl && (
          <p className="muted">
            {t(
              "只转写有人说话的片段。转写结果保留在本机，标为未核对，不会写入正式会议纪要。原始音频不会自动上传。",
            )}
          </p>
        )}
        <label>
          {text("环境转写语言")}
          <select
            value={draft.transcriptionLanguage}
            disabled={saving || active}
            onChange={(event) =>
              update({
                transcriptionLanguage: event.target.value as "zh" | "en",
              })
            }
          >
            <option value="zh">{text("中文")}</option>
            <option value="en">{text("英文")}</option>
          </select>
        </label>
        {!draft.remoteAsrUrl && (
          <details>
            <summary>{t("高级选项 · 转写处理器")}</summary>
            <label>
              {text("转写推理")}
              <select
                value={draft.transcriptionProvider}
                disabled={saving || active}
                onChange={(event) =>
                  update({
                    transcriptionProvider: event.target.value as "auto" | "cpu",
                  })
                }
              >
                <option value="auto">
                  {text("自动（当前安装包回退 CPU）")}
                </option>
                <option value="cpu">{text("仅 CPU")}</option>
              </select>
            </label>
            <p>
              {text(
                "设置主要影响开启后的新片段；应用恢复时会补扫尚未入队的人声片段。",
              )}
            </p>
          </details>
        )}
      </section>
      <section className="service-group">
        <h3>{t("事件摘要")}</h3>
        {!state.settings.consent && (
          <p className="muted">
            {t("请先在「服务与权限」中允许发送数据，再选择摘要可使用的内容。")}
          </p>
        )}
        <label className="checkbox">
          <input
            type="checkbox"
            checked={draft.shareEventTitles}
            disabled={
              saving || (!state.settings.consent && !draft.shareEventTitles)
            }
            onChange={(e) => update({ shareEventTitles: e.target.checked })}
          />
          {text(
            "手动生成事件摘要时，允许发送已保存的窗口标题（可能包含私人信息）",
          )}
        </label>
        <label className="checkbox">
          <input
            type="checkbox"
            checked={draft.shareEventTranscripts}
            disabled={
              saving ||
              (!state.settings.consent && !draft.shareEventTranscripts)
            }
            onChange={(e) =>
              update({ shareEventTranscripts: e.target.checked })
            }
          />
          {text("手动生成事件摘要时，允许发送环境转写摘录")}
        </label>
      </section>
      <section className="service-group ambient-daily-summary">
        <h3>{text("每日总结")}</h3>
        <label className="checkbox">
          <input
            type="checkbox"
            checked={draft.shareTranscripts}
            disabled={
              saving || (!state.settings.consent && !draft.shareTranscripts)
            }
            onChange={(e) => update({ shareTranscripts: e.target.checked })}
          />
          {text("允许手动及定时日报向分析服务发送环境转写摘录")}
        </label>
        <label className="checkbox">
          <input
            type="checkbox"
            checked={draft.dailySummaryEnabled}
            disabled={saving || active}
            onChange={(event) =>
              update({ dailySummaryEnabled: event.target.checked })
            }
          />
          {text("启用定时每日总结")}
        </label>
        <label>
          {text("每日总结时间")}
          <input
            type="time"
            value={draft.dailySummaryTime}
            disabled={saving || active}
            onChange={(event) =>
              setDraft({ ...draft, dailySummaryTime: event.target.value })
            }
            onBlur={() => void save(draft)}
          />
        </label>
        <button
          onClick={() =>
            void run({ op: "ambient.dailySummary.generate" })
              .then((value) => {
                setDailySummary(value as AmbientDailySummary);
                setMessage(text("总结已生成"));
              })
              .catch((error) => setMessage((error as Error).message))
          }
        >
          {text("生成今天的总结")}
        </button>
        {dailySummary && (
          <div className="daily-summary-content">
            <p>{dailySummary.content.overview}</p>
            <strong>{text("完成事项")}</strong>
            <ul>
              {dailySummary.content.accomplishments.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
            <strong>{t("待办")}</strong>
            <ul>
              {dailySummary.content.todos.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
            <strong>{text("限制")}</strong>
            <ul>
              {dailySummary.content.limitations.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          </div>
        )}
      </section>
      <div className="form-footer service-save">
        {state.ambient?.meetingActive && !state.ambient.resumeAfterMeeting && (
          <span>{t("会议录制中")}</span>
        )}
        {state.ambient?.lastError && (
          <span className="error-text" role="alert">
            {state.ambient.lastError}
          </span>
        )}
        {status === "off" || status === "error" ? (
          <button
            className="primary"
            disabled={
              saving ||
              state.ambient?.meetingActive ||
              !draft.enabled ||
              !draft.consent
            }
            onClick={() => void run({ op: "ambient.start" })}
          >
            {text("开始全天记录")}
          </button>
        ) : (
          <>
            <span role="status">
              {text("当前状态：")}
              {statusText}
            </span>
            {status === "paused" ? (
              <button
                disabled={state.ambient?.meetingActive}
                onClick={() => void run({ op: "ambient.resume" })}
              >
                {text("恢复记录")}
              </button>
            ) : (
              <button onClick={() => void run({ op: "ambient.pause" })}>
                {text("暂停记录")}
              </button>
            )}
            <button onClick={() => void run({ op: "ambient.stop" })}>
              {text("结束全天记录")}
            </button>
          </>
        )}
        <span className="save-status" role="status">
          {message}
        </span>
      </div>
    </section>
  );
}
