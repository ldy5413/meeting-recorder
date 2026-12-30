import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ActivityEvent } from "../shared/ambient-events";
import type { Request, State, Meeting } from "../shared/types";
import { ambientDefaults } from "../shared/ambient";
import type {
  AmbientTimelineData,
  AmbientTimelineBlock,
  AmbientCandidateStatus,
  AmbientCaptureStatus,
} from "../shared/ambient";
import {
  activityCalendar,
  type Activity,
  type ActivityKind,
} from "../shared/ambient-calendar";
import type { MessageKey } from "../shared/messages";
import { Icon, PageHeading } from "./AppShell";
import { AmbientRangeDialog, candidateRange } from "./AmbientRangeDialog";
import { t, useUiLanguage, localizeMessage } from "./i18n";

type Run = (request: Request) => Promise<any>;
const labels: Record<ActivityKind, MessageKey> = {
  active: "本机操作",
  quiet: "本机无近期输入",
  call: "通话",
  pause: "采集暂停",
  excluded: "已排除",
  idle: "空闲",
  locked: "锁屏",
  unknown: "活动未知",
  still: "画面基本静止",
  changed: "屏幕变化",
  error: "采集异常",
  candidate: "会议候选",
  meeting: "会议",
};
const statuses: Record<AmbientCaptureStatus, MessageKey> = {
  off: "采集已停止",
  starting: "等待设备",
  recording: "正在采集",
  paused: "手动暂停",
  idle: "空闲",
  locked: "锁屏",
  excluded: "已排除",
  error: "采集异常",
  stopping: "正在停止",
};
const candidateLabels: Record<AmbientCandidateStatus, MessageKey> = {
  candidate: "待确认",
  ended: "已结束",
  ignored: "已忽略",
  interrupted: "已中断",
  confirmed: "已确认",
  promoted: "已提升为会议",
};
const sections = {
  timeline: "时间线",
  accomplishments: "完成事项",
  todos: "待办",
  blockers: "阻塞",
  meetings: "会议",
  limitations: "限制说明",
} as const;
const fields = Object.keys(sections) as (keyof typeof sections)[];
const day = (value: Date) => value.toLocaleDateString("sv-SE");
const time = (ms: number, seconds = false) =>
  new Date(ms).toTimeString().slice(0, seconds ? 8 : 5);
function shift(date: string, n: number) {
  const d = new Date(`${date}T12:00:00`);
  d.setDate(d.getDate() + n);
  return day(d);
}
function duration(ms: number) {
  if (ms > 0 && ms < 60000) return t("不足 1 分钟");
  const m = Math.round(ms / 60000);
  if (m && m % 60 === 0) return t("{p0} 小时", { p0: m / 60 });
  return m < 60
    ? t("{p0} 分钟", { p0: m })
    : t("{p0} 小时 {p1} 分钟", { p0: Math.floor(m / 60), p1: m % 60 });
}
function period(a: Activity) {
  const seconds = a.end - a.start < 60000;
  return (
    time(a.start, seconds) +
    (a.end > a.start ? ` – ${time(a.end, seconds)}` : "")
  );
}
function title(a: Activity) {
  if (a.kind === "pause")
    return t(
      a.evidence[0].event?.detail === "meeting"
        ? "会议录制期间暂停采集"
        : "手动暂停",
    );
  if (a.kind === "meeting") return a.title!;
  if (a.kind === "call") return t("检测到双向通话");
  if (a.kind !== "active") return t(labels[a.kind]);
  if (a.apps)
    return t(a.apps.length > 1 ? "切换应用 · {p0}" : "多个窗口 · {p0}", {
      p0: a.apps.join(" / "),
    });
  if (a.title) return a.title;
  if (!a.app) return t("本机操作");
  const p = { p0: a.app };
  if (
    /^(orca|code|cursor|devenv|pycharm64|windowsterminal|powershell|idea64)$/i.test(
      a.app,
    )
  )
    return t("开发工具 · {p0}", p);
  if (/^(msedge|chrome|firefox|brave|arc)$/i.test(a.app))
    return t("在 {p0} 中查看网页", p);
  if (
    /^(slack|ms-teams|teams|wechat|weixin|outlook|lark|discord)$/i.test(a.app)
  )
    return t("在 {p0} 中沟通", p);
  if (/^(winword|excel|powerpnt|wps|notion|onenote)$/i.test(a.app))
    return t("在 {p0} 中处理文档", p);
  return t("使用 {p0}", p);
}
function tone(kind: ActivityKind) {
  if (kind === "active") return "local";
  if (kind === "meeting" || kind === "call" || kind === "candidate")
    return kind;
  return kind === "changed" ? "changes" : "rest";
}
const eventLabels: Record<ActivityEvent["category"], MessageKey> = {
  ...labels,
  development: "开发工具",
  communication: "消息与沟通",
  documents: "文档处理",
  browsing: "网页浏览",
  mixed: "零碎事务",
};
function eventTitle(event: ActivityEvent) {
  if (event.summary) return event.summary.title;
  if (event.meetingTitle) return event.meetingTitle;
  const label = t(eventLabels[event.category]);
  if (event.category === "mixed") return label;
  const subject = event.titles[0]?.replace(
    / - (Visual Studio Code|Cursor|Google Chrome|Microsoft Edge)$/i,
    "",
  );
  return subject ? `${label} · ${subject}` : label;
}
function EventCard({
  event,
  open,
}: {
  event: ActivityEvent;
  open: () => void;
}) {
  const { category, start, end, summary, excerpt, apps, titles } = event;
  const windows = titles.slice(
    category === "mixed" || event.meetingTitle ? 0 : 1,
    3,
  );
  const note =
    summary?.text ??
    event.meetingFact ??
    (excerpt
      ? `${t("机器转写 · 未核对")} · ${excerpt}`
      : windows.length
        ? t("相关窗口：{p0}", { p0: windows.join(" / ") })
        : null);
  const color =
    category === "communication"
      ? "call"
      : category === "documents" ||
          category === "browsing" ||
          category === "mixed"
        ? "changes"
        : category === "development"
          ? "local"
          : tone(category);
  return (
    <button
      className="day-event"
      data-tone={color}
      id={`event-${event.id}`}
      onClick={open}
    >
      <time>
        {time(start, end - start < 60000)}
        {end > start && <small>{time(end, end - start < 60000)}</small>}
      </time>
      <span className="day-event-body">
        <span className="day-row">
          <strong>{eventTitle(event)}</strong>
          {end > start && <small>{duration(end - start)}</small>}
        </span>
        {note && <span className="day-event-note">{note}</span>}
        <span className="day-row">
          {summary && (
            <small className="day-tag">{t("AI 摘要 · 未核对")}</small>
          )}
          {event.meetingRange && (
            <small>
              {t("会议")} · {time(event.meetingRange[0])} –{" "}
              {time(event.meetingRange[1])}
            </small>
          )}
          {apps.length > 0 && (
            <small>{t("使用了 {p0}", { p0: apps.join(" / ") })}</small>
          )}
          <small>{t("{p0} 条明细", { p0: event.activityIds.length })}　›</small>
        </span>
      </span>
    </button>
  );
}
function markdown(value: string) {
  return value
    .replace(/[\\`*_{}[\]()#+\-.!|><]/g, "\\$&")
    .replace(/[\r\n]+/g, " ");
}
function report(data: AmbientTimelineData, activities: Activity[]) {
  const lines = [
    `# ${t("全天工作记录")} · ${data.date}`,
    "",
    `## ${t("活动日历")}`,
    "",
    ...activities.map(
      (a) =>
        `- ${period(a)} · ${markdown(title(a))}${a.app ? ` · ${markdown(a.app)}` : ""}`,
    ),
  ];
  const summary = data.summary?.content;
  if (summary) {
    lines.push("", `## ${t("每日总结")}`, "", markdown(summary.overview));
    for (const key of fields)
      if (summary[key].length)
        lines.push(
          "",
          `### ${t(sections[key])}`,
          ...summary[key].map((s) => `- ${markdown(s)}`),
        );
  }
  return lines.join("\n") + "\n";
}

function EvidencePicker({
  items,
  images,
  run,
  refresh,
}: {
  items: AmbientTimelineBlock[];
  images: boolean;
  run: Run;
  refresh: () => void;
}) {
  const [index, setIndex] = useState(0);
  const [missing, setMissing] = useState("");
  const i = Math.min(index, items.length - 1);
  const item = items[i];
  if (!item) return null;
  const { frame, audio, transcript } = item;
  const move = (d: number) => setIndex(i + d);
  return (
    <section className="day-evidence">
      <div className="day-row">
        <strong>
          {t(images ? "截图" : "音频片段")} · {items.length}
        </strong>
        <button
          disabled={!i}
          aria-label={t(images ? "上一张截图" : "上个片段")}
          onClick={() => move(-1)}
        >
          ‹
        </button>
        <select
          aria-label={t(images ? "选择截图" : "选择音频")}
          value={i}
          onChange={(e) => setIndex(Number(e.target.value))}
        >
          {items.map((b, n) => (
            <option value={n} key={b.id}>
              {new Date(b.startedAt).toTimeString().slice(0, 8)}{" "}
              {b.frame?.displayName ??
                b.audio?.activity?.title ??
                b.audio?.activity?.app}
              {b.transcript?.text ? " · T" : ""}
            </option>
          ))}
        </select>
        <button
          disabled={i === items.length - 1}
          aria-label={t(images ? "下一张截图" : "下个片段")}
          onClick={() => move(1)}
        >
          ›
        </button>
      </div>
      {frame &&
        (missing === item.id ? (
          <p className="muted">{t("画面已过期或不可用")}</p>
        ) : (
          <img
            key={item.id}
            className="ambient-frame-preview"
            src={`meeting://ambient-frames/${frame.sessionId}/${frame.file}`}
            onError={() => setMissing(item.id)}
            alt={`${frame.displayName} ${time(Date.parse(frame.capturedAt))}`}
          />
        ))}
      {audio && (
        <audio
          key={item.id}
          controls
          preload="none"
          src={`meeting://ambient-audio/${audio.sessionId}/${audio.file}`}
        />
      )}
      {transcript && (
        <div className="day-transcript">
          <strong>
            {t(
              transcript.status === "failed"
                ? "环境转写失败"
                : transcript.status === "queued"
                  ? "排队中"
                  : transcript.status === "running"
                    ? "进行中"
                    : transcript.status === "cancelled"
                      ? "已取消"
                      : "机器转写 · 未核对",
            )}
          </strong>
          <p>{transcript.text || transcript.error || "—"}</p>
          {transcript.status === "failed" && (
            <button
              onClick={() =>
                void run({ op: "ambient.transcript.retry", id: transcript.id })
                  .then(refresh)
                  .catch(() => {})
              }
            >
              {t("重试")}
            </button>
          )}
        </div>
      )}
    </section>
  );
}

function ActivityDetails({
  activity: a,
  state,
  run,
  refresh,
  openMeeting,
  createFromCandidate,
}: {
  createFromCandidate: () => void;
  activity: Activity;
  state: State;
  run: Run;
  refresh: () => void;
  openMeeting: (m: Meeting) => void;
}) {
  const block = a.evidence[0];
  const meeting = state.meetings.find(
    (m) => m.id === block.meetingId && !m.deletedAt,
  );
  const paused = ["pause", "idle", "locked", "excluded"].includes(a.kind);
  return (
    <aside
      className="day-detail"
      data-tone={tone(a.kind)}
      aria-label={t("活动详情")}
    >
      <div className="day-row">
        <span className="day-tag">{t(labels[a.kind])}</span>
        <time>{period(a)}</time>
      </div>
      <h2>{title(a)}</h2>
      {a.app && <b>{a.app}</b>}
      <p className="muted">
        {paused
          ? t("此时段暂停采集，未保存音频或截图。")
          : a.kind === "quiet"
            ? t("没有近期键鼠输入，可能在阅读或等待后台任务。")
            : ["unknown", "changed", "still"].includes(a.kind)
              ? t(
                  "旧版没有输入记录，画面变化可能来自后台或远程操作，不计入本机操作。",
                )
              : a.kind === "active"
                ? t("根据前台应用和近期输入估算，不代表实际工时。")
                : block.candidate
                  ? t("候选状态：{p0}", {
                      p0: t(candidateLabels[block.candidate.status]),
                    })
                  : block.event?.detail || ""}
      </p>
      {block.candidate && !block.meetingId && (
        <button className="primary" onClick={createFromCandidate}>
          {t("从候选补建会议")}
        </button>
      )}
      {meeting && (
        <button onClick={() => openMeeting(meeting)}>
          {t("打开关联会议")}
        </button>
      )}
      <EvidencePicker
        items={a.evidence.filter((b) => b.frame)}
        images
        run={run}
        refresh={refresh}
      />
      <EvidencePicker
        items={a.evidence.filter((b) => b.audio)}
        images={false}
        run={run}
        refresh={refresh}
      />
    </aside>
  );
}

export function AmbientWorkspace({
  state,
  run,
  settings,
  openMeeting,
}: {
  state: State;
  run: Run;
  settings: () => void;
  openMeeting: (m: Meeting) => void;
}) {
  const locale = useUiLanguage();
  const [today, setToday] = useState(day(new Date()));
  const [chosen, setDate] = useState<string>();
  const date = chosen ?? today;
  const [result, setResult] = useState<AmbientTimelineData>();
  const data = result?.date === date ? result : undefined;
  const [selected, setSelected] = useState<string>();
  const [error, setError] = useState("");
  const [refreshKey, update] = useState(0);
  const [operation, setOperation] = useState<Request["op"]>();
  const busy = !!operation;
  const refresh = () => update((k) => k + 1);
  const status = state.ambient?.status ?? "off";
  useEffect(() => {
    let cancelled = false;
    let loading = false;
    const load = async () => {
      if (loading) return;
      loading = true;
      try {
        const next = await run({ op: "ambient.timeline.get", date });
        if (!cancelled) {
          setResult(next);
          setError("");
        }
      } catch (e) {
        if (!cancelled) setError((e as Error).message);
      } finally {
        loading = false;
      }
    };
    void load();
    const timer = setInterval(() => {
      setToday(day(new Date()));
      if (!document.hidden && date === today) void load();
    }, 30000);
    const visible = () => {
      if (!document.hidden) {
        setToday(day(new Date()));
        void load();
      }
    };
    document.addEventListener("visibilitychange", visible);
    return () => {
      cancelled = true;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [date, today, refreshKey, status]);
  const events = data?.events ?? [];
  const [opened, setOpened] = useState<string>();
  const [range, setRange] = useState<{
    from: number;
    to: number;
    candidateId?: string;
    ongoing?: boolean;
  }>();
  const [authorizing, setAuthorizing] = useState(false);
  const position = useRef<{ id: string; top: number } | null>(null);
  const event = opened
    ? events.find((e) => e.activityIds.includes(opened))
    : undefined;
  const page = () => document.getElementById("main-content");
  const openEvent = (e: ActivityEvent) => {
    position.current = { id: e.id, top: page()?.scrollTop ?? 0 };
    setSelected(e.activityIds[0]);
    setOpened(e.id);
  };
  useLayoutEffect(() => {
    const scroll = page();
    if (!scroll || !position.current) return;
    if (opened) {
      scroll.scrollTop = 0;
      document.getElementById("day-back")?.focus({ preventScroll: true });
    } else {
      scroll.scrollTop = position.current.top;
      document
        .getElementById(`event-${position.current.id}`)
        ?.focus({ preventScroll: true });
      position.current = null;
    }
  }, [opened]);
  const activities = useMemo(() => {
    if (!event) return [];
    const ids = new Set(event.activityIds);
    return activityCalendar(data?.blocks ?? []).filter((a) => ids.has(a.id));
  }, [data, event]);
  const ready = state.settings.consent && !!state.settings.model.trim();
  const available = ready && events.some((e) => e.canSummarize);
  const pending = events.some((e) => e.canSummarize && !e.summary);
  const prefs = state.settings.ambient ?? ambientDefaults;
  const meetingActive = state.ambient?.meetingActive;
  const capturing = !!state.ambient?.sessionId;
  const startCapture = async () => {
    setOperation("ambient.start");
    try {
      if (!prefs.enabled || !prefs.consent) {
        await run({
          op: "settings.save",
          settings: {
            ...state.settings,
            ambient: { ...prefs, enabled: true, consent: true },
          },
        });
      }
      setAuthorizing(false);
      await run({ op: "ambient.start" });
    } finally {
      setOperation(undefined);
    }
  };
  const current =
    activities.find((a) => a.id === selected) ?? activities.at(-1);
  useEffect(() => {
    if (!current || selected) return;
    const card = document.getElementById(`activity-${current.id}`);
    const agenda = card?.parentElement;
    if (card && agenda)
      agenda.scrollTop =
        card.offsetTop + card.offsetHeight - agenda.clientHeight;
  }, [current?.id, selected]);
  const from = event?.start ?? 0;
  const to = Math.max(event?.end ?? 0, from + 1);
  const steps = Math.min(6, Math.ceil((to - from) / 300_000));
  const lane = (a: Activity) =>
    a.kind === "meeting" || a.kind === "candidate" ? a.kind : "activity";
  const lanes = (["activity", "meeting", "candidate"] as const).filter((key) =>
    activities.some((a) => lane(a) === key),
  );
  const useCandidate = (a: Activity) => {
    const candidate = a.evidence[0].candidate;
    if (!candidate) return;
    if (candidate.meetingId) {
      const linked = state.meetings.find(
        (m) => m.id === candidate.meetingId && !m.deletedAt,
      );
      if (linked) openMeeting(linked);
      else setError(t("该候选已关联会议，请刷新后查看。"));
      return;
    }
    setRange(candidateRange(candidate));
  };
  const pick = (id: string) => {
    setSelected(id);
    document
      .getElementById(`activity-${id}`)
      ?.scrollIntoView({ block: "nearest" });
  };
  const selectDate = (value: string) => {
    if (value) {
      position.current = null;
      setOpened(undefined);
      setDate(value === today ? undefined : value);
      setSelected(undefined);
    }
  };
  const change = (request: Request) => {
    setOperation(request.op);
    void run(request)
      .then(refresh)
      .catch(() => {})
      .finally(() => setOperation(undefined));
  };
  const summary = data?.summary?.content;
  return (
    <>
      <PageHeading
        title={t("全天工作台")}
        description={t("本地整理 · 每 30 秒更新")}
      >
        <span
          className="day-status"
          role="status"
          data-live={status === "recording"}
        >
          <Icon name={status === "recording" ? "wave" : "clock"} />
          {t(
            state.ambient?.resumeAfterMeeting
              ? "会议结束后自动恢复"
              : meetingActive && !capturing
                ? "会议录制中"
                : statuses[status],
          )}
        </span>
        {!meetingActive && (
          <button
            className={capturing && status !== "paused" ? undefined : "primary"}
            disabled={busy || status === "stopping" || authorizing}
            onClick={() => {
              if (capturing)
                change({
                  op: status === "paused" ? "ambient.resume" : "ambient.pause",
                });
              else if (!prefs.enabled || !prefs.consent) setAuthorizing(true);
              else void startCapture().catch(() => {});
            }}
          >
            {t(
              !capturing
                ? "开始采集"
                : status === "paused"
                  ? "恢复采集"
                  : "暂停采集",
            )}
          </button>
        )}
        <button onClick={settings}>{t("采集设置")}</button>
        <button
          disabled={busy || !data?.overview.audioClipCount}
          onClick={() => {
            const audio = data!.blocks.filter((b) => b.audio);
            setRange({
              from: event?.start ?? Date.parse(audio[0].startedAt),
              to: event?.end ?? Date.parse(audio.at(-1)!.endedAt!),
            });
          }}
        >
          {t("按时段补建会议")}
        </button>
      </PageHeading>
      {range && (
        <AmbientRangeDialog
          {...range}
          entireEvent={!!opened}
          state={state}
          run={run}
          close={() => setRange(undefined)}
          openMeeting={openMeeting}
        />
      )}
      <div className="ambient-workspace content-container">
        {authorizing && !capturing && !meetingActive && (
          <section className="day-panel capture-consent" aria-live="polite">
            <p>
              {t(
                "开启后会保存麦克风、系统声音和所有显示器的截图，保留 {p0} 天。工作日程内会自动开始采集（{p1} – {p2}）。",
                {
                  p0: prefs.retentionDays,
                  p1: prefs.workStart,
                  p2: prefs.workEnd,
                },
              )}
            </p>
            <div className="day-row">
              <button
                className="primary"
                disabled={busy}
                onClick={() => void startCapture().catch(() => {})}
              >
                {t("允许并开始采集")}
              </button>
              <button disabled={busy} onClick={() => setAuthorizing(false)}>
                {t("取消")}
              </button>
            </div>
          </section>
        )}
        {state.ambient?.lastError && (
          <p role="alert">{localizeMessage(state.ambient.lastError)}</p>
        )}
        <div className="day-panel">
          <div className="day-row day-bar">
            <button
              aria-label={t("前一天")}
              onClick={() => selectDate(shift(date, -1))}
            >
              ‹
            </button>
            <input
              type="date"
              aria-label={t("日期")}
              value={date}
              onChange={(e) => selectDate(e.target.value)}
            />
            <button
              aria-label={t("后一天")}
              onClick={() => selectDate(shift(date, 1))}
            >
              ›
            </button>
            <button onClick={() => selectDate(today)}>{t("今天")}</button>
            <button className="day-refresh" onClick={refresh}>
              {t("刷新")}
            </button>
            <button
              disabled={busy || !data}
              onClick={() =>
                data &&
                change({
                  op: "ambient.export",
                  date,
                  content: report(data, activityCalendar(data.blocks)),
                })
              }
            >
              {t("导出 Markdown")}
            </button>
          </div>
          <div className="day-week">
            {Array.from({ length: 7 }, (_, i) => {
              const key = shift(
                date,
                i - ((new Date(`${date}T12:00:00`).getDay() + 6) % 7),
              );
              const d = new Date(`${key}T12:00:00`);
              return (
                <button
                  key={key}
                  aria-pressed={key === date}
                  title={key}
                  onClick={() => selectDate(key)}
                >
                  <span>
                    {d.toLocaleDateString(locale, { weekday: "short" })}
                  </span>
                  <b>{d.getDate()}</b>
                </button>
              );
            })}
          </div>
          {!!activities.length && (
            <>
              <div
                className="day-scale"
                aria-label={t("全天时间线")}
                style={{ height: 30 * lanes.length }}
              >
                {lanes.map((key, index) => (
                  <span
                    className="day-lane"
                    key={key}
                    style={{ top: index * 30 }}
                  >
                    {t(key === "activity" ? "活动日历" : labels[key])}
                  </span>
                ))}
                {Array.from({ length: steps + 1 }, (_, i) => (
                  <time key={i} style={{ left: `${(i / steps) * 100}%` }}>
                    {time(from + (i / steps) * (to - from), to - from < 60000)}
                  </time>
                ))}
                {activities.map((a) => {
                  const candidate = a.kind === "candidate";
                  const action = candidate
                    ? t(
                        a.evidence[0].meetingId
                          ? "打开关联会议"
                          : "从候选补建会议",
                      )
                    : title(a);
                  const label = `${period(a)} · ${action}`;
                  const top = 30 * lanes.indexOf(lane(a));
                  const left = (100 * (a.start - from)) / (to - from);
                  const width = (100 * (a.end - a.start)) / (to - from);
                  return (
                    <button
                      key={a.id}
                      data-tone={tone(a.kind)}
                      aria-label={label}
                      aria-pressed={candidate ? undefined : a === current}
                      data-align={left + width / 2 > 50 ? "right" : "left"}
                      onClick={() => {
                        if (candidate) {
                          setSelected(a.id);
                          useCandidate(a);
                        } else pick(a.id);
                      }}
                      style={{ top, left: `${left}%`, width: `${width}%` }}
                    >
                      {candidate && (
                        <span className="day-candidate-action">{action} ›</span>
                      )}
                    </button>
                  );
                })}
              </div>
              <div className="day-row day-legend">
                {[...new Set(activities.map((a) => a.kind))].map((kind) => {
                  const total = activities
                    .filter((a) => a.kind === kind)
                    .reduce((sum, a) => sum + a.end - a.start, 0);
                  return (
                    <span key={kind} data-tone={tone(kind)}>
                      <i />
                      {t(labels[kind])} {total > 0 && <b>{duration(total)}</b>}
                    </span>
                  );
                })}
              </div>
            </>
          )}
        </div>
        {error && <p role="alert">{localizeMessage(error)}</p>}
        <div className="day-row day-heading">
          {event ? (
            <>
              <button
                id="day-back"
                onClick={() => {
                  setOpened(undefined);
                  setSelected(undefined);
                }}
              >
                ‹　{t("返回概览")}
              </button>
              <h2>
                {t("活动日历")} · {eventTitle(event)}
              </h2>
              <small>{t("{p0} 个时段", { p0: activities.length })}</small>
            </>
          ) : (
            <>
              <h2>{t("事件概览")}</h2>
              <small>
                {events.length} {t("个事件")}
              </small>
              {!!events.length && (
                <button
                  className="day-refresh"
                  disabled={busy || !available || !pending}
                  onClick={() =>
                    change({ op: "ambient.events.generate", date })
                  }
                >
                  {t(
                    operation === "ambient.events.generate"
                      ? "生成中…"
                      : available && !pending
                        ? "事件摘要已更新"
                        : "生成事件摘要",
                  )}
                </button>
              )}
            </>
          )}
        </div>
        {!event && events.length ? (
          <>
            <small className="day-event-privacy">
              {available ? (
                <>
                  {t(
                    "仅手动生成时向分析服务发送事件类别、关联会议内容和以下已授权线索，不发送截图或音频。",
                  )}{" "}
                  {t("窗口标题：{p0} · 转写摘录：{p1}", {
                    p0: t(prefs?.shareEventTitles ? "允许发送" : "不发送"),
                    p1: t(prefs?.shareEventTranscripts ? "允许发送" : "不发送"),
                  })}
                </>
              ) : !ready ? (
                t(
                  "事件在本地整理。使用 AI 摘要前，请先在服务与权限中配置分析模型并确认数据发送说明。",
                )
              ) : (
                t(
                  "没有可发送的内容。可在采集设置中保存窗口标题，并单独授权事件摘要使用标题或转写摘录。",
                )
              )}
            </small>
            <div className="day-events" aria-label={t("事件概览")}>
              {events.map((e) => (
                <EventCard event={e} key={e.id} open={() => openEvent(e)} />
              ))}
            </div>
          </>
        ) : current ? (
          <div className="day-layout">
            <div className="day-agenda" aria-label={t("活动日历")}>
              {activities.map((a) => {
                const excerpt = a.evidence.find((b) => b.transcript?.text)
                  ?.transcript?.text;
                const cover = a.evidence.find((b) => b.frame)?.frame;
                return (
                  <button
                    id={`activity-${a.id}`}
                    key={a.id}
                    data-tone={tone(a.kind)}
                    className="day-card"
                    aria-pressed={a === current}
                    onClick={() => setSelected(a.id)}
                  >
                    <time>
                      {time(a.start, a.end - a.start < 60000)}
                      {a.end > a.start && (
                        <small>{time(a.end, a.end - a.start < 60000)}</small>
                      )}
                    </time>
                    <span className="day-copy">
                      <strong>{title(a)}</strong>
                      <small>
                        {[
                          a.app,
                          a.end > a.start ? duration(a.end - a.start) : null,
                          a.kind === "active" ? t("本机操作") : null,
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </small>
                      {excerpt && (
                        <span>
                          {t("机器转写 · 未核对")} · {excerpt.slice(0, 90)}
                        </span>
                      )}
                    </span>
                    {cover && tone(a.kind) !== "rest" && (
                      <img
                        alt=""
                        loading="lazy"
                        onError={(e) => (e.currentTarget.hidden = true)}
                        src={`meeting://ambient-frames/${cover.sessionId}/${cover.file}`}
                      />
                    )}
                  </button>
                );
              })}
            </div>
            <ActivityDetails
              key={current.id}
              activity={current}
              createFromCandidate={() => useCandidate(current)}
              state={state}
              run={run}
              refresh={refresh}
              openMeeting={openMeeting}
            />
          </div>
        ) : (
          <section className="day-empty">
            <Icon name="clock" />
            <h3>{data ? t("这一天还没有记录") : t("加载中")}</h3>
            <p className="muted">{t("新活动会自动出现在这里。")}</p>
          </section>
        )}
        <section className="day-panel day-report">
          <div className="day-row">
            <h2>{t("每日总结")}</h2>
            <button
              disabled={!data || busy || !events.length}
              onClick={() =>
                change({ op: "ambient.dailySummary.generate", date })
              }
            >
              {t("生成 / 更新")}
            </button>
          </div>
          <small>
            {t(
              "本地日历无需联网。生成日报会向分析服务发送时段信息和会议内容，不发送截图、窗口标题或音频。",
            )}{" "}
            {t(
              state.settings.ambient?.shareTranscripts
                ? "已允许发送环境转写摘录。"
                : "未发送环境转写正文。",
            )}
          </small>
          {summary && (
            <>
              <p>{summary.overview}</p>
              {fields.map((key) =>
                summary[key].length ? (
                  <div key={key}>
                    <h3>{t(sections[key])}</h3>
                    <ul>
                      {summary[key].map((s, i) => (
                        <li key={i}>{s}</li>
                      ))}
                    </ul>
                  </div>
                ) : null,
              )}
            </>
          )}
        </section>
      </div>
    </>
  );
}
