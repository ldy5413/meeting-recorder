import { useMemo, useState, type ReactNode } from "react";
import type {
  Evidence,
  Meeting,
  MemoryEdit,
  Request,
  State,
  VisualFrame,
} from "../shared/types";
import {
  agenda,
  currentAnalysis,
  hasReview,
  meetingDate,
  projectMemory,
  type MemoryItem,
  type Source,
} from "../shared/project-memory";
import { Icon, PageHeading } from "./AppShell";
import { t, uiLocale } from "./i18n";

export type ProposalSelection = Source;
type Props = {
  state: State;
  project: string;
  setProject: (id: string) => void;
  refs: (e: Evidence[], frames?: VisualFrame[]) => ReactNode;
  review: (p: Source) => void;
  defaults: () => void;
  run: (r: Request) => Promise<unknown>;
  open: (m: Meeting) => void;
  library: () => void;
  ask: () => void;
};
const date = (at: string) =>
  new Date(at).toLocaleDateString(uiLocale(), {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
const question = (item: MemoryItem) =>
  uiLocale() === "en"
    ? `Any updates on “${item.text}”?`
    : `「${item.text}」进展如何？`;
function status(i: MemoryItem) {
  if (i.conflict) return t("与已核实记录不同");
  if (i.status === "complete")
    return i.verified?.status === "complete"
      ? t("已完成")
      : t("会上已报告完成");
  if (i.status === "replaced") return t("原决定已调整");
  if (i.quiet) return t("连续三场未见更新");
  if (i.kind === "decision") return t("决策");
  return i.display.change === "new" ? t("新增待办") : t("待办有进展");
}
export function MeetingPrep({
  state,
  meeting,
  open,
}: {
  state: State;
  meeting: Meeting;
  open: () => void;
}) {
  const top = useMemo(
    () =>
      agenda(
        projectMemory(
          {
            ...state,
            meetings: state.meetings.filter(
              (m) =>
                m.id !== meeting.id &&
                Date.parse(meetingDate(m)) <= Date.parse(meetingDate(meeting)),
            ),
          },
          meeting.projectId!,
        ),
      ).slice(0, 3),
    [state.meetings, state.projects, state.records, meeting],
  );
  return top.length ? (
    <details className="memory-prep">
      <summary>
        <Icon name="note" />
        {t("会前提纲")}
        <span>{question(top[0])}</span>
      </summary>
      <ol>
        {top.map((i) => (
          <li key={i.id}>{question(i)}</li>
        ))}
      </ol>
      <button onClick={open}>{t("查看项目记忆")} →</button>
    </details>
  ) : null;
}
function Thread({
  item: i,
  label,
  edit,
  refs,
  review,
  meetingName,
  asQuestion = false,
}: {
  item: MemoryItem;
  label: string;
  edit: (e: MemoryEdit) => Promise<unknown>;
  refs: Props["refs"];
  review: Props["review"];
  meetingName: (id: string) => string;
  asQuestion?: boolean;
}) {
  const [expanded, setExpanded] = useState(false),
    [draft, setDraft] = useState<string | null>(null);
  const follow = i.follow ? t("取消关注") : t("关注事项");
  const save = (e: MemoryEdit) =>
    void edit(e)
      .then(() => {
        if ("correction" in e) setDraft(null);
      })
      .catch(() => {});
  const source = i.latest.source;
  return (
    <article
      className="memory-thread"
      data-state={i.conflict || i.quiet ? "attention" : i.status}
    >
      <div className="memory-thread-head">
        <button
          className="memory-trigger"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          <span className="memory-symbol">
            <Icon
              name={
                i.conflict
                  ? "shield"
                  : i.status === "complete"
                    ? "check"
                    : i.kind === "decision"
                      ? "note"
                      : "clock"
              }
            />
          </span>
          <span className="memory-info">
            <span className="memory-meta">
              <b>{status(i)}</b>
              <span>
                {i.correction
                  ? t("已纠正")
                  : i.display.verified
                    ? t("已人工核实")
                    : t("AI 整理")}
              </span>
              <time>{date(i.display.at)}</time>
            </span>
            <strong>{asQuestion ? question(i) : i.text}</strong>
            <span className="memory-origin">
              {[label, i.owner, i.due].filter(Boolean).join(" · ")}
            </span>
          </span>
          <Icon name="chevron" />
        </button>
        <button
          className="memory-star"
          title={follow}
          aria-label={follow}
          aria-pressed={i.follow}
          onClick={() => save({ follow: !i.follow })}
        >
          <Icon name="star" />
        </button>
      </div>
      {i.conflict && (
        <div className="memory-conflict">
          <b>{t("会议中的新说法")}</b> · {date(i.latest.at)} ·{" "}
          {meetingName(i.latest.meetingId)}
          <p>{i.latest.text}</p>
          {refs(i.latest.evidence, i.latest.frames)}
          <div className="memory-actions">
            {source && (
              <button onClick={() => review(source)}>{t("核实新说法")}</button>
            )}
            <button onClick={() => save({ dismiss: i.latest.key })}>
              {t("保留已核实记录")}
            </button>
          </div>
        </div>
      )}
      {expanded && (
        <div className="memory-detail">
          {draft === null ? (
            <div className="memory-actions">
              <button onClick={() => setDraft(i.text)}>{t("纠正")}</button>
              {i.correction && (
                <button onClick={() => save({ correction: null })}>
                  {t("恢复自动整理")}
                </button>
              )}
              {source && !i.conflict && (
                <button onClick={() => review(source)}>
                  <Icon name="shield" />
                  {i.correction || i.display !== i.latest
                    ? t("核实会议原话")
                    : t("标为已核实")}
                </button>
              )}
            </div>
          ) : (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                save({ correction: draft.trim() });
              }}
            >
              <label>
                {t("纠正事项描述")}
                <textarea
                  autoFocus
                  rows={3}
                  maxLength={8000}
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                />
              </label>
              <p>{t("只修改项目记忆中的描述，原始纪要和核实记录保持不变。")}</p>
              <div className="memory-actions">
                <button className="primary" disabled={!draft.trim()}>
                  {t("保存")}
                </button>
                <button type="button" onClick={() => setDraft(null)}>
                  {t("取消")}
                </button>
              </div>
            </form>
          )}
          <ol className="memory-history">
            {i.events
              .slice()
              .reverse()
              .map((e) => (
                <li key={e.key}>
                  <div className="memory-meta">
                    {date(e.at)} · {meetingName(e.meetingId)} ·{" "}
                    {e.verified ? t("已人工核实") : t("AI 整理")}
                  </div>
                  <strong>{e.text}</strong>
                  <blockquote>
                    {e.evidence.map((x) => x.quote).join(" / ")}
                  </blockquote>
                  {refs(e.evidence, e.frames)}
                </li>
              ))}
          </ol>
        </div>
      )}
    </article>
  );
}

function Copy({ text, caption }: { text: string; caption: string }) {
  const [hint, setHint] = useState("");
  return (
    <button
      disabled={!text}
      onClick={() =>
        void navigator.clipboard
          .writeText(text)
          .then(
            () => setHint(t("已复制")),
            () => setHint(t("复制失败，请手动复制")),
          )
          .finally(() => setTimeout(() => setHint(""), 2000))
      }
    >
      <Icon name="copy" />
      {hint || caption}
    </button>
  );
}
function Weekly({
  items,
  origin,
  refs,
}: {
  items: MemoryItem[];
  origin: (id: string) => string;
  refs: Props["refs"];
}) {
  const [last, setLast] = useState(false);
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - ((start.getDay() + 6) % 7) - (last ? 7 : 0));
  const end = new Date(start);
  end.setDate(start.getDate() + 7);
  const rows = items.flatMap((i) => {
    const event = i.events
      .filter((e) => Date.parse(e.at) >= +start && Date.parse(e.at) < +end)
      .at(-1);
    if (!event) return [];
    const group =
      event.change === "complete"
        ? t("已报告完成")
        : i.kind === "decision"
          ? t("决定变化")
          : event.change === "new"
            ? t("待跟进")
            : t("本周进展");
    return [
      {
        event,
        group,
        text:
          event === i.display && i.correction
            ? `${i.correction} · ${t("已纠正")}`
            : event.text,
      },
    ];
  });
  const groups = [...new Set(rows.map((r) => r.group))].map((name) => ({
    name,
    list: rows.filter((r) => r.group === name),
  }));
  const title = `${t("会议周报")} · ${date(start.toISOString())} – ${date(new Date(+end - 1).toISOString())}`;
  return (
    <section className="memory-panel memory-report">
      <div className="memory-panel-title">
        <h2>{title}</h2>
        <div className="memory-actions">
          <button aria-pressed={!last} onClick={() => setLast(false)}>
            {t("本周")}
          </button>
          <button aria-pressed={last} onClick={() => setLast(true)}>
            {t("上周")}
          </button>
          <Copy
            caption={t("复制周报")}
            text={
              rows.length
                ? [
                    title,
                    ...groups.map((g) =>
                      [
                        g.name,
                        ...g.list.map(
                          (r) => `- ${r.text} (${origin(r.event.meetingId)})`,
                        ),
                      ].join("\n"),
                    ),
                  ].join("\n\n")
                : ""
            }
          />
        </div>
      </div>
      <p>{t("按会议日期整理，仅包含项目会议中提及的内容。")}</p>
      {!rows.length && <p>{t("该周没有会议更新")}</p>}
      {groups.map((g) => (
        <section key={g.name}>
          <h3>{g.name}</h3>
          {g.list.map(({ event: e, text }) => (
            <div key={e.key}>
              <strong>{text}</strong>
              <div className="memory-meta">
                {date(e.at)} · {origin(e.meetingId)}
                {refs(e.evidence, e.frames)}
              </div>
            </div>
          ))}
        </section>
      ))}
    </section>
  );
}

export function ProjectTracking({
  state,
  project,
  setProject,
  refs,
  review,
  defaults,
  run,
  open,
  library,
  ask,
}: Props) {
  const tabs = {
    overview: t("项目概览"),
    threads: t("事项追踪"),
    prep: t("会前提纲"),
    week: t("会议周报"),
  };
  const [tab, setTab] = useState<keyof typeof tabs>("overview");
  const [filter, setFilter] = useState("all"),
    [query, setQuery] = useState(""),
    [limit, setLimit] = useState(30);
  const items = useMemo(
    () => projectMemory(state, project),
    [state.meetings, state.projects, state.records, project],
  );
  const meetings = state.meetings
    .filter((m) => m.projectId && (!project || project === m.projectId))
    .sort((a, b) => Date.parse(meetingDate(b)) - Date.parse(meetingDate(a)));
  const names = new Map(state.projects.map((p) => [p.id, p.name]));
  const byId = new Map(meetings.map((m) => [m.id, m]));
  const origin = (id: string) => {
    const m = byId.get(id);
    return m
      ? [!project && names.get(m.projectId!), m.title]
          .filter(Boolean)
          .join(" · ")
      : t("最近删除");
  };
  const openActions = agenda(items);
  const todo = openActions.slice(0, 5),
    followed = items.filter((i) => i.follow),
    decisions = items.filter(
      (i) => i.kind === "decision" && i.status === "open",
    );
  const lead = todo[0] ?? decisions[0] ?? items[0];
  const latest = meetings.find((m) => currentAnalysis(m)?.claims.length);
  const analysis = latest && currentAnalysis(latest);
  const summary = analysis?.claims.find(
    (c, index) =>
      (c.kind === "summary" || c.kind === "topic") &&
      !hasReview(analysis, index),
  );
  function showThreads(type = "all", search = "") {
    setTab("threads");
    setFilter(type);
    setQuery(search);
    setLimit(30);
  }
  const visible = items.filter(
    (i) =>
      (filter === "all" ||
        filter === i.kind ||
        (filter === "follow" && i.follow) ||
        (filter === "quiet" && i.quiet) ||
        (filter === "verified" && i.verified)) &&
      [i.text, ...i.events.map((e) => e.text)].some((text) =>
        text.toLowerCase().includes(query.toLowerCase().trim()),
      ),
  );
  const row = (i: MemoryItem, asQuestion = false) => (
    <Thread
      key={i.id}
      item={i}
      label={origin(i.display.meetingId)}
      asQuestion={asQuestion}
      refs={refs}
      review={review}
      meetingName={origin}
      edit={(edit) =>
        run({ op: "project.memory", id: i.projectId, itemId: i.id, edit })
      }
    />
  );
  const recent = [...items]
    .sort((a, b) => Number(b.conflict) - Number(a.conflict))
    .slice(0, 6);
  return (
    <>
      <PageHeading
        title={project ? (names.get(project) ?? t("项目记忆")) : t("项目记忆")}
        description={t("随会议分析自动更新。核实是可选操作，原文始终保留。")}
      >
        <select
          aria-label={t("追踪项目")}
          value={project}
          onChange={(e) => setProject(e.target.value)}
        >
          <option value="">{t("全部项目")}</option>
          {state.projects.map((p) => (
            <option value={p.id} key={p.id}>
              {p.name}
            </option>
          ))}
        </select>
        <button
          aria-label={t("项目默认设置")}
          title={t("项目默认设置")}
          onClick={defaults}
        >
          <Icon name="settings" />
        </button>
        {project && (
          <button className="primary" onClick={ask}>
            <Icon name="ask" />
            {t("项目问答")}
          </button>
        )}
      </PageHeading>
      <div className="content-container tracking-page">
        <nav className="memory-tabs">
          {(Object.keys(tabs) as (keyof typeof tabs)[]).map((k) => (
            <button key={k} aria-pressed={tab === k} onClick={() => setTab(k)}>
              {tabs[k]}
            </button>
          ))}
          <button onClick={library}>
            {t("项目会议")} <Icon name="arrow" />
          </button>
        </nav>
        {tab === "overview" && (
          <div className="memory-layout">
            <div className="memory-column">
              <section className="memory-hero">
                <div className="memory-art" aria-hidden="true">
                  <Icon name="layers" />
                </div>
                <div className="memory-kicker">
                  <Icon name="ask" />
                  {todo.length
                    ? t("下次先问")
                    : decisions.length
                      ? t("上次定下了什么")
                      : t("最近一次讨论")}
                </div>
                <h2>
                  {todo.length
                    ? question(todo[0])
                    : (lead?.text ?? summary?.text ?? t("还没有项目记忆"))}
                </h2>
                <p>
                  {lead
                    ? [
                        lead.correction
                          ? t("已纠正")
                          : lead.display.verified
                            ? t("已人工核实")
                            : t("AI 整理"),
                        origin(lead.display.meetingId),
                        date(lead.display.at),
                        lead.owner,
                        lead.due,
                      ]
                        .filter(Boolean)
                        .join(" · ")
                    : summary
                      ? latest?.title
                      : t(
                          "把会议归入项目并生成分析，进展与决策就会自动出现在这里。",
                        )}
                </p>
                <div className="memory-actions">
                  {lead ? (
                    <>
                      <button
                        onClick={() =>
                          todo.length
                            ? setTab("prep")
                            : showThreads("all", lead.text)
                        }
                      >
                        {todo.length ? t("会前提纲") : t("查看来龙去脉")}{" "}
                        <Icon name="arrow" />
                      </button>
                      {refs(lead.display.evidence, lead.display.frames)}
                    </>
                  ) : summary ? (
                    refs(summary.evidence, analysis?.visual?.frames)
                  ) : (
                    <button onClick={library}>{t("会议库")} →</button>
                  )}
                </div>
              </section>
              {summary && lead && (
                <div className="memory-summary">
                  <strong>{origin(latest!.id)}</strong>
                  <p>{summary.text}</p>
                  {refs(summary.evidence, analysis?.visual?.frames)}
                </div>
              )}
              {items.length > 0 && (
                <section className="memory-panel">
                  <div className="memory-panel-title">
                    <h2>{t("最近进展")}</h2>
                    <button
                      className="memory-link"
                      onClick={() => showThreads()}
                    >
                      {t("查看全部事项")} →
                    </button>
                  </div>
                  {recent.map((i) => row(i))}
                </section>
              )}
            </div>
            <div className="memory-column">
              <section className="memory-panel memory-side">
                <h2>
                  <Icon name="star" />
                  {t("重点关注")}
                </h2>
                {followed.length ? (
                  followed.slice(0, 5).map((i) => (
                    <button
                      className="memory-entry"
                      key={i.id}
                      onClick={() => showThreads("follow", i.text)}
                    >
                      <strong>{i.text}</strong>
                      <span>
                        {status(i)} · {date(i.display.at)}
                      </span>
                    </button>
                  ))
                ) : (
                  <p>{t("点星标关注事项，后续进展会优先出现在这里。")}</p>
                )}
                {followed.length > 5 && (
                  <button
                    className="memory-link"
                    onClick={() => showThreads("follow")}
                  >
                    {t("查看全部事项")} →
                  </button>
                )}
              </section>
              <section className="memory-panel memory-side">
                <h2>
                  <Icon name="library" />
                  {t("最近会议")}
                </h2>
                {meetings.slice(0, 5).map((m) => (
                  <button
                    className="memory-entry"
                    key={m.id}
                    onClick={() => open(m)}
                  >
                    <strong>{m.title}</strong>
                    <span>
                      {[
                        !project && names.get(m.projectId!),
                        date(meetingDate(m)),
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </span>
                  </button>
                ))}
                {!meetings.length && <p>{t("尚无会议")}</p>}
                <button className="memory-link" onClick={library}>
                  {t("项目会议")} →
                </button>
              </section>
            </div>
          </div>
        )}
        {tab === "threads" && (
          <section className="memory-panel">
            <div className="memory-panel-title">
              <select
                value={filter}
                aria-label={t("项目记录筛选")}
                onChange={(e) => {
                  setFilter(e.target.value);
                  setLimit(30);
                }}
              >
                {Object.entries({
                  all: t("全部事项"),
                  follow: t("重点关注"),
                  todo: t("待办"),
                  decision: t("决策"),
                  quiet: t("长期未更新"),
                  verified: t("已核实"),
                }).map(([k, v]) => (
                  <option key={k} value={k}>
                    {v}
                  </option>
                ))}
              </select>
              <input
                type="search"
                value={query}
                placeholder={t("搜索事项与历史")}
                aria-label={t("搜索事项与历史")}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setLimit(30);
                }}
              />
            </div>
            {visible.slice(0, limit).map((i) => row(i))}
            {!visible.length && <p>{t("没有匹配的事项")}</p>}
            {visible.length > limit && (
              <button onClick={() => setLimit(limit + 30)}>
                {t("显示更多事项")}
              </button>
            )}
          </section>
        )}
        {tab === "prep" && (
          <section className="memory-panel">
            <div className="memory-panel-title">
              <h2>{t("建议提问")}</h2>
              <Copy
                caption={t("复制提纲")}
                text={[
                  ...todo.map(
                    (i) => `- ${question(i)} (${origin(i.display.meetingId)})`,
                  ),
                  ...decisions
                    .slice(0, 5)
                    .map(
                      (i) =>
                        `- ${t("已定事项")} · ${i.text} (${origin(i.display.meetingId)})`,
                    ),
                ].join("\n")}
              />
            </div>
            <p>
              {todo.length
                ? t("提纲根据未完成的待办整理，优先列出你关注的事项。")
                : t("目前没有要跟进的待办")}
            </p>
            {todo.map((i) => row(i, true))}
            {openActions.length > 5 && (
              <button
                className="memory-link"
                onClick={() => showThreads("todo")}
              >
                {t("查看全部事项")} →
              </button>
            )}
            {decisions.length > 0 && (
              <>
                <h2>{t("已定事项")}</h2>
                {decisions.slice(0, 5).map((i) => row(i))}
              </>
            )}
          </section>
        )}
        {tab === "week" && <Weekly items={items} origin={origin} refs={refs} />}
      </div>
    </>
  );
}
