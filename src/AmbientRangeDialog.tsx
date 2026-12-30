import { useEffect, useRef, useState } from "react";
import {
  maxAmbientRangeMs,
  type AmbientCandidate,
  type AmbientRangePreview,
} from "../shared/ambient";
import type { Meeting, Request, State } from "../shared/types";
import { localizeMessage, t } from "./i18n";

const clock = (ms: number) => new Date(ms).toTimeString().slice(0, 8);
const local = (ms: number) =>
  `${new Date(ms).toLocaleDateString("sv-SE")}T${clock(ms)}`;

export function candidateRange(candidate: AmbientCandidate) {
  const ongoing = candidate.status === "candidate" || !candidate.endedAt;
  return {
    candidateId: candidate.id,
    from: Date.parse(candidate.startedAt),
    to: ongoing ? Date.now() : Date.parse(candidate.endedAt!),
    ongoing,
  };
}

function MediaPreview({
  media,
  start,
  end,
}: {
  media: AmbientRangePreview;
  start: number;
  end: number;
}) {
  const [audio, setAudio] = useState(0);
  const [image, setImage] = useState(0);
  const clip = media.clips[audio],
    frame = media.frames[image];
  const origin = clip && Date.parse(clip.startedAt);
  return (
    <details className="range-preview">
      <summary>{t("预览素材")}</summary>
      <div className="range-grid">
        {clip && (
          <div>
            <select
              aria-label={t("选择音频")}
              value={audio}
              onChange={(e) => setAudio(+e.target.value)}
            >
              {media.clips.map((c, i) => (
                <option key={c.id} value={i}>
                  {clock(Math.max(start, Date.parse(c.startedAt)))} –{" "}
                  {clock(Math.min(end, Date.parse(c.endedAt)))}
                </option>
              ))}
            </select>
            <audio
              controls
              preload="none"
              key={clip.id}
              src={`meeting://ambient-audio/${clip.sessionId}/${clip.file}#t=${Math.max(0, (start - origin) / 1000)},${(Math.min(end, Date.parse(clip.endedAt)) - origin) / 1000}`}
            />
          </div>
        )}
        {frame && (
          <div>
            <select
              aria-label={t("选择截图")}
              value={image}
              onChange={(e) => setImage(+e.target.value)}
            >
              {media.frames.map((f, i) => (
                <option key={f.id} value={i}>
                  {clock(Date.parse(f.capturedAt))} · {f.displayName}
                </option>
              ))}
            </select>
            <img
              src={`meeting://ambient-frames/${frame.sessionId}/${frame.file}`}
              alt={frame.displayName}
            />
          </div>
        )}
      </div>
    </details>
  );
}

export function AmbientRangeDialog({
  from,
  to,
  entireEvent,
  candidateId,
  ongoing,
  state,
  run,
  close,
  openMeeting,
}: {
  from: number;
  to: number;
  entireEvent: boolean;
  candidateId?: string;
  ongoing?: boolean;
  state: State;
  run: (r: Request) => Promise<any>;
  close: () => void;
  openMeeting: (m: Meeting) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const anchor = useRef<number | undefined>(undefined);
  const [first, setFirst] = useState(
    local(entireEvent ? from : Math.max(from, to - 3600000)),
  );
  const [last, setLast] = useState(local(Math.ceil(to / 1000) * 1000));
  const [title, setTitle] = useState("");
  const [project, setProject] = useState("");
  const [action, setAction] = useState("save");
  const [saveFrames, setSaveFrames] = useState(true);
  const [visual, setVisual] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [result, setResult] = useState<{
    start: number;
    end: number;
    media: AmbientRangePreview;
  }>();
  const start = Date.parse(first),
    end = Date.parse(last);
  const outsideCandidate = !!candidateId && (start >= to || end <= from);
  const valid =
    !outsideCandidate && end > start && end - start <= maxAmbientRangeMs;
  const media =
    result?.start === start && result.end === end ? result.media : undefined;
  const includeFrames = saveFrames && !!media?.frames.length;
  const tooMany = includeFrames && media!.frames.length > 1000;
  const { settings } = state;
  const isLocal = settings.asrMode === "local";
  const canAnalyze = settings.consent && !!settings.model.trim();
  const analyze = action === "analyze";
  const useVisuals =
    analyze && includeFrames && visual && !!settings.visualConsent;
  const defaultTitle = valid
    ? `${t("会议")} ${first.replace("T", " ")} – ${clock(end)}`
    : "";
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  useEffect(() => {
    setResult(undefined);
    setError("");
    setVisual(false);
    if (!valid) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      void run({
        op: "ambient.range.preview",
        start: new Date(start).toISOString(),
        end: new Date(end).toISOString(),
      })
        .then((media) => {
          if (!cancelled) setResult({ start, end, media });
        })
        .catch((e) => {
          if (!cancelled) setError(e.message);
        });
    }, 200);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [start, end, refresh]);
  const lower = candidateId ? from - 300000 : from;
  const upper = candidateId ? to + 300000 : to;
  const extension = (before: boolean) => {
    const edge = before ? from : Math.ceil(to / 1000) * 1000;
    const options = [0, 1, 3, 5].map((minutes) => ({
      minutes,
      value: local(edge + (before ? -1 : 1) * minutes * 60000),
    }));
    const selected = options.find((o) => o.value === (before ? first : last));
    return (
      <label>
        {t(before ? "提前开始" : "延后结束")}
        <select
          value={selected?.minutes ?? ""}
          onChange={(e) =>
            (before ? setFirst : setLast)(
              options.find((o) => o.minutes === +e.target.value)!.value,
            )
          }
        >
          {!selected && (
            <option disabled value="">
              {t("自定义时间")}
            </option>
          )}
          {options.map(({ minutes }) => (
            <option key={minutes} value={minutes}>
              {minutes ? t("{p0} 分钟", { p0: minutes }) : t("不扩展")}
            </option>
          ))}
        </select>
      </label>
    );
  };
  const percent = (value: number) =>
    Math.min(
      100,
      Math.max(0, ((value - lower) / Math.max(1, upper - lower)) * 100),
    );
  const pointerTime = (e: React.PointerEvent) => {
    const rect = e.currentTarget.getBoundingClientRect();
    return (
      Math.round(
        (lower +
          (upper - lower) *
            Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width))) /
          1000,
      ) * 1000
    );
  };
  const disabled =
    pending ||
    !media?.clips.length ||
    tooMany ||
    (analyze && !canAnalyze) ||
    (action !== "save" && !isLocal && !settings.consent);
  const submit = async () => {
    if (disabled || !media) return;
    setPending(true);
    setError("");
    try {
      const meeting = await run({
        op: "ambient.range.create",
        candidateId,
        start: new Date(start).toISOString(),
        end: new Date(end).toISOString(),
        revision: media.revision,
        title: title.trim() || defaultTitle,
        projectId: project || null,
        includeFrames,
      });
      openMeeting(meeting);
      if (action !== "save")
        void run({
          op: "job.start",
          id: meeting.id,
          kind: analyze ? "transcribeAndAnalyze" : "transcribe",
          useVisuals,
        }).catch(() => {});
    } catch (e) {
      setError((e as Error).message);
      setPending(false);
    }
  };
  return (
    <dialog
      ref={dialog}
      className="modal wide range-dialog"
      aria-labelledby="range-title"
      onCancel={(e) => {
        e.preventDefault();
        if (!pending) close();
      }}
    >
      <h2 id="range-title">
        {candidateId
          ? t("会议候选 · {p0} – {p1}", { p0: clock(from), p1: clock(to) })
          : t("按时段补建会议")}
      </h2>
      {ongoing && (
        <p className="warning">
          {t(
            "通话还在进行。现在补建只会保存已有片段，不会追加后续录音。建议通话结束后再补建。",
          )}
        </p>
      )}
      <p className="dialog-description">
        {t(
          "拖选时间段，或输入起止时间。仅使用已保存的录音和定时截图，不会中断采集。",
        )}
      </p>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <fieldset disabled={pending}>
          {candidateId && (
            <div className="range-grid range-extensions">
              {extension(true)}
              {extension(false)}
            </div>
          )}
          <div className="range-grid">
            <label>
              {t("开始时间")}
              <input
                type="datetime-local"
                step="1"
                required
                value={first}
                onChange={(e) => setFirst(e.target.value)}
              />
            </label>
            <label>
              {t("结束时间")}
              <input
                type="datetime-local"
                step="1"
                required
                value={last}
                onChange={(e) => setLast(e.target.value)}
              />
            </label>
          </div>
          <div
            className="range-track"
            aria-hidden="true"
            onPointerDown={(e) => {
              if (pending || e.button !== 0) return;
              anchor.current = pointerTime(e);
              e.currentTarget.setPointerCapture(e.pointerId);
            }}
            onPointerMove={(e) => {
              if (
                anchor.current === undefined ||
                !e.currentTarget.hasPointerCapture(e.pointerId)
              )
                return;
              const time = pointerTime(e);
              if (time === anchor.current) return;
              setFirst(local(Math.min(time, anchor.current)));
              setLast(local(Math.max(time, anchor.current)));
            }}
            onLostPointerCapture={() => {
              anchor.current = undefined;
            }}
          >
            {valid && (
              <span
                style={{
                  left: `${percent(start)}%`,
                  right: `${100 - percent(end)}%`,
                }}
              />
            )}
          </div>
          <div className="range-times">
            <time>{clock(lower)}</time>
            {valid && (
              <strong>
                {t("已选 {p0} 分 {p1} 秒", {
                  p0: Math.floor((end - start) / 60000),
                  p1: ((end - start) / 1000) % 60,
                })}
              </strong>
            )}
            <time>{clock(upper)}</time>
          </div>
          <section className="range-media" aria-label={t("可用素材")}>
            <div className="day-row" aria-live="polite">
              {outsideCandidate ? (
                t("所选时段与会议候选不重叠。")
              ) : !valid ? (
                t("结束时间须晚于开始时间，单次最长约 12 小时 25 分钟。")
              ) : media ? (
                <>
                  <strong>
                    {t("音频片段")} · {media.clips.length}
                  </strong>
                  <span>
                    {t("截图")} · {media.frames.length}
                  </span>
                </>
              ) : (
                !error && t("加载中")
              )}
              <button
                type="button"
                className="day-refresh"
                onClick={() => setRefresh((k) => k + 1)}
              >
                {t("刷新")}
              </button>
            </div>
            {media && (
              <>
                {!media.clips.length && (
                  <p className="warning">{t("所选时段没有可用音频")}</p>
                )}
                {!!media.missing && (
                  <p className="warning">
                    {t("缺失或损坏的文件已跳过：{p0}", { p0: media.missing })}
                  </p>
                )}
                {!!media.gaps.length && (
                  <details className="warning">
                    <summary>
                      {t("录音缺口将保留为静音（列出 1 秒及以上的间隔）")} ·{" "}
                      {media.gaps.length}
                    </summary>
                    {media.gaps.map(([a, b]) => (
                      <div key={a}>
                        {clock(Date.parse(a))} – {clock(Date.parse(b))}
                      </div>
                    ))}
                  </details>
                )}
                {!!media.clips.length && (
                  <MediaPreview
                    key={media.revision}
                    media={media}
                    start={start}
                    end={end}
                  />
                )}
              </>
            )}
          </section>
          <div className="range-grid">
            <label>
              {t("会议名称")}
              <input
                value={title}
                placeholder={defaultTitle}
                maxLength={300}
                onChange={(e) => setTitle(e.target.value)}
              />
            </label>
            <label>
              {t("所属项目")}
              <select
                value={project}
                onChange={(e) => setProject(e.target.value)}
              >
                <option value="">{t("未归入项目")}</option>
                {state.projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              {t("创建后")}
              <select
                value={action}
                onChange={(e) => setAction(e.target.value)}
              >
                <option value="save">{t("仅保存到本机")}</option>
                <option
                  value="transcribe"
                  disabled={!isLocal && !settings.consent}
                >
                  {t("转录")}
                </option>
                <option value="analyze" disabled={!canAnalyze}>
                  {t("转录并分析")}
                </option>
              </select>
            </label>
            {!!media?.frames.length && (
              <label className="checkbox">
                <input
                  type="checkbox"
                  checked={saveFrames}
                  onChange={(e) => {
                    setSaveFrames(e.target.checked);
                    setVisual(false);
                  }}
                />
                {t("将截图保存到会议")}
              </label>
            )}
          </div>
          {tooMany && (
            <div className="warning">
              {t("截图超过 1000 张，请缩短时段或只保存音频")}
            </div>
          )}
          {action !== "save" && (
            <div className="muted">
              {t(isLocal ? "在本机重新转录" : "音频将发送到配置的转录服务。")}{" "}
              {analyze && t("转录和会议背景将发送到分析服务。")}
            </div>
          )}
          {analyze && includeFrames && (
            <label className="checkbox">
              <input
                type="checkbox"
                disabled={!settings.visualConsent}
                checked={useVisuals}
                onChange={(e) => setVisual(e.target.checked)}
              />
              {t("发送所选时段的截图用于分析")}
            </label>
          )}
          {analyze && includeFrames && !settings.visualConsent && (
            <div className="warning">
              {t("请先在「服务与备份」确认关键画面的发送范围。")}
            </div>
          )}
          {error && (
            <div role="alert" className="alert error">
              {localizeMessage(error)}
            </div>
          )}
          <div className="dialog-actions">
            <button type="button" onClick={close}>
              {t("取消")}
            </button>
            <button className="primary" disabled={disabled}>
              {t(
                pending
                  ? "正在补建会议…"
                  : analyze
                    ? "创建并分析"
                    : action === "transcribe"
                      ? "创建并转录"
                      : "创建会议",
              )}
            </button>
          </div>
        </fieldset>
      </form>
    </dialog>
  );
}
