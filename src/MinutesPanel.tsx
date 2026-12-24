import { useState, type ReactNode } from "react";
import type {
  MeetingMinutes,
  Analysis,
  AnalysisTemplate,
  Job,
  Meeting,
  MinutesPoint,
  MinutesSection,
  Request,
} from "../shared/types";
import { analysisIsStale } from "../shared/minutes";
import { basicMinutes, checkedBrief } from "../shared/basic-minutes";
import { labelsFor } from "../shared/language";
import { contextOf } from "../shared/analysis";
import { t, templateName, languageName, uiLocale } from "./i18n";
import "./minutes.css";

function BasicSection({
  title,
  indices,
  render,
}: {
  title: string;
  indices: number[];
  render: (index: number) => ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  return (
    <section className="minutes-section">
      <h3>
        {title} · {indices.length}
      </h3>
      <ul>{indices.slice(0, 3).map(render)}</ul>
      {indices.length > 3 && (
        <details onToggle={(e) => setExpanded(e.currentTarget.open)}>
          <summary>{t("查看其余 {p0} 条", { p0: indices.length - 3 })}</summary>
          {expanded && <ul>{indices.slice(3).map(render)}</ul>}
        </details>
      )}
    </section>
  );
}

export function MinutesPanel({
  meeting,
  analysis,
  minutes,
  chooseMinutes,
  templates,
  jobs,
  renderClaim,
  run,
}: {
  meeting: Meeting;
  analysis: Analysis;
  minutes?: MeetingMinutes;
  chooseMinutes: (id: string) => void;
  templates: AnalysisTemplate[];
  jobs: Job[];
  renderClaim: (index: number) => ReactNode;
  run: (request: Request) => Promise<unknown>;
}) {
  const [templateId, setTemplate] = useState(
    meeting.context?.templateId ??
      analysis.snapshot?.template.id ??
      "project-progress",
  );
  const [requirements, setRequirements] = useState(
    meeting.context?.additionalRequirements ?? "",
  );
  const [language, setLanguage] = useState<"auto" | "zh-CN" | "en">(
    meeting.context?.reportLanguage ?? "auto",
  );
  const [saving, setSaving] = useState(false);
  const [scope, setScope] = useState<"minutes" | "full">("minutes");
  const busy =
    saving ||
    !!meeting.deletedAt ||
    jobs.some(
      (j) =>
        j.meetingId === meeting.id && ["queued", "running"].includes(j.status),
    );
  const stale = analysisIsStale(meeting, analysis);
  const pending =
    minutes?.resolutions?.filter((r) => r.status === "pending") ?? [];
  const basic = basicMinutes(meeting, analysis);
  const brief = checkedBrief(meeting, analysis, jobs);
  const evidence = (indices: number[]) => (
    <details className="minutes-evidence">
      <summary>
        {t("查看依据（{p0} 条详细分析）", { p0: indices.length })}
      </summary>
      {indices.map((i) => (
        <div key={i}>{renderClaim(i)}</div>
      ))}
    </details>
  );
  const point = (p: MinutesPoint, index: number) => (
    <li key={index}>
      <p>{p.text}</p>
      {evidence(p.sourceIndices)}
    </li>
  );
  const section = (s: MinutesSection, i: number, depth = 0): ReactNode => (
    <section className={`minutes-section depth-${depth}`} key={i}>
      {depth ? <h4>{s.title}</h4> : <h3>{s.title}</h3>}
      {!!s.items.length && <ul>{s.items.map(point)}</ul>}
      {s.children.map((c, index) => section(c, index, depth + 1))}
    </section>
  );
  return (
    <div className="minutes-panel">
      {minutes ? (
        <>
          {!!pending.length && (
            <section className="minutes-section" role="status">
              <h3 className="warning">
                {t("已完成，有 {p0} 项待确认", { p0: pending.length })}
              </h3>
              {pending.map((r) => (
                <div key={r.sourceIndex}>{renderClaim(r.sourceIndex)}</div>
              ))}
            </section>
          )}
          {!!minutes.content.overview.length && (
            <div className="minutes-overview">
              <h3>{t("全场总览")}</h3>
              <ul>
                {minutes.content.overview.map((p, i) => (
                  <li key={i}>
                    <p>{p.text}</p>
                  </li>
                ))}
              </ul>
              {evidence([
                ...new Set(
                  minutes.content.overview.flatMap((p) => p.sourceIndices),
                ),
              ])}
            </div>
          )}
          <div className="minutes-toolbar">
            <label>
              {t("纪要版本")}
              <select
                aria-label={t("纪要版本")}
                value={minutes.id}
                onChange={(e) => chooseMinutes(e.target.value)}
              >
                {analysis.minutes!.map((m, i) => (
                  <option key={m.id} value={m.id}>
                    {i + 1} · {templateName(m.template)} ·{" "}
                    {new Date(m.created).toLocaleString(uiLocale())}
                  </option>
                ))}
              </select>
            </label>
            <span>
              {t("报告语言")}: {languageName(minutes.language.locale)}
            </span>
            <select
              aria-label={t("纪要导出范围")}
              value={scope}
              onChange={(e) => setScope(e.target.value as typeof scope)}
            >
              <option value="minutes">{t("仅导出纪要")}</option>
              <option value="full">{t("包含详细分析与证据")}</option>
            </select>
            <button
              onClick={() =>
                void run({
                  op: "export",
                  id: meeting.id,
                  analysisId: analysis.id,
                  minutesId: minutes.id,
                  scope,
                  format: "md",
                }).catch(() => {})
              }
            >
              {t("导出纪要 Markdown")}
            </button>
          </div>
          {minutes.content.overview.length ? (
            <>{minutes.content.sections.map((s, i) => section(s, i))}</>
          ) : (
            <p className="muted">{t("详细分析中没有通过审核的事实条目。")}</p>
          )}
        </>
      ) : basic.length ? (
        <div className="basic-minutes">
          {brief && (
            <>
              <h3>{t("精简版纪要")}</h3>
              <p className="muted">
                {t(
                  "仅展示已核对的正文。未通过依据核对 {p0} 条，待补充 {p1} 项。",
                  { p0: brief.rejected, p1: brief.missing.length },
                )}
              </p>
              {brief.items.map(({ headings, point: entry }, i) => (
                <section className="minutes-section" key={i}>
                  <h4>{headings.join(" / ")}</h4>
                  <ul>{point(entry, i)}</ul>
                </section>
              ))}
              {!!brief.pending.length && (
                <>
                  <h4>{t("未纳入精简版的决策和待办")}</h4>
                  {evidence(brief.pending)}
                </>
              )}
              {!!brief.references.length && (
                <details>
                  <summary>{t("待核对的原始引文（非纪要结论）")}</summary>
                  {brief.references.map((i) => (
                    <section key={i}>
                      <h4>{t("依据 {p0}", { p0: i + 1 })}</h4>
                      {analysis.claims[i].evidence.map((e, n) => (
                        <blockquote key={n}>{e.quote}</blockquote>
                      ))}
                      {evidence([i])}
                    </section>
                  ))}
                </details>
              )}
            </>
          )}
          <details open={!brief}>
            <summary>{t("基础版纪要")}</summary>
            <p className="muted">
              {t(
                "按已审核的详细分析分类整理，共 {p0} 条。展开依据可查看原文或画面。",
                { p0: analysis.claims.length },
              )}
            </p>
            {basic.map(({ kind, indices }) => (
              <BasicSection
                key={kind}
                title={labelsFor(analysis.language)[kind]}
                indices={indices}
                render={(i) => {
                  const claim = analysis.claims[i];
                  return (
                    <li key={i}>
                      <p>{claim.text}</p>
                      {claim.kind === "todo" && (
                        <p className="muted">
                          {t("负责人：")}
                          {claim.owner || t("未明确")}　{t("截止：")}
                          {claim.due || t("未明确")}
                        </p>
                      )}
                      {evidence([i])}
                    </li>
                  );
                }}
              />
            ))}
          </details>
        </div>
      ) : (
        <div className="minutes-empty">
          <h3>{t("把整场会议的重点放在一起")}</h3>
          <p>{t("基于已有详细分析归并议题，按模板提炼结果与下一步。")}</p>
        </div>
      )}
      <details className="minutes-settings" open={!minutes}>
        <summary>{t("提炼设置")}</summary>
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            setSaving(true);
            try {
              await run({
                op: "meeting.context",
                id: meeting.id,
                context: {
                  ...contextOf(meeting.context),
                  templateId,
                  additionalRequirements: requirements,
                  reportLanguage: language,
                },
              });
              await run({
                op: "job.start",
                id: meeting.id,
                kind: "synthesize",
                sourceAnalysisId: analysis.id,
              });
              chooseMinutes("");
            } catch {
              /* The shared request handler displays errors. */
            } finally {
              setSaving(false);
            }
          }}
        >
          <label>
            {t("纪要模板")}
            <select
              aria-label={t("纪要模板")}
              value={templateId}
              onChange={(e) => setTemplate(e.target.value)}
            >
              {templates.map((template) => (
                <option key={template.id} value={template.id}>
                  {templateName(template)}
                </option>
              ))}
            </select>
          </label>
          <label>
            {t("报告语言")}
            <select
              aria-label={t("报告语言")}
              value={language}
              onChange={(e) => setLanguage(e.target.value as typeof language)}
            >
              <option value="auto">{t("沿用详细分析语言")}</option>
              <option value="zh-CN">简体中文</option>
              <option value="en">English</option>
            </select>
          </label>
          <label>
            {t("本次提炼重点")}
            <textarea
              aria-label={t("本次提炼重点")}
              rows={3}
              value={requirements}
              maxLength={10000}
              onChange={(e) => setRequirements(e.target.value)}
              placeholder={t(
                "例如：重点说明讨论结果、分歧和下一步，技术参数按需保留。",
              )}
            />
          </label>
          <p className="muted">
            {t("重新提炼会保留已有纪要版本，复用此份详细分析。")}
          </p>
          <button className="primary" disabled={busy || stale} type="submit">
            {busy
              ? t("处理中")
              : minutes
                ? t("重新提炼纪要")
                : t("生成全场纪要")}
          </button>
        </form>
      </details>
    </div>
  );
}
