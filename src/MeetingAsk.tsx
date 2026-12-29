import { localizeMessage, t, uiLocale } from "./i18n";
import {
  Fragment,
  memo,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { compiler, RuleType } from "markdown-to-jsx";
import type {
  AskProgress,
  AskThread,
  AskTurn,
  AskScope,
  Bridge,
  Evidence,
  State,
} from "../shared/types";
import { Icon } from "./AppShell";

const scopeOf = (s: AskScope) =>
  s.projectId ? `project:${s.projectId}` : `meeting:${s.meetingId}`;
const time = (iso: string) =>
  new Date(iso).toLocaleTimeString(uiLocale(), {
    hour: "2-digit",
    minute: "2-digit",
  });
const date = (iso: string) =>
  new Date(iso).toLocaleDateString(uiLocale(), {
    month: "short",
    day: "numeric",
  });
const pending = (turn?: AskTurn) => !!turn && !turn.answer && !turn.error;
const sourceLabel = (e: Evidence, number: number) =>
  `${e.frameId ? t("画面") : t("原文")} ${number}`;

// CommonMark leaves **决定：**次日开会 literal. Only fix labels in prose.
function emphasizeLabels(text: string) {
  return text
    .split(/\*\*([^*\n]+：)\*\*(?=\S)/)
    .map((s, i) => (i % 2 ? <strong key={i}>{s}</strong> : s));
}

function numbered(
  text: string,
  evidence: Evidence[],
  render?: (source: Evidence, number: number, key: number) => ReactNode,
) {
  return text.split(/\[([\da-f-]{36})\]/i).map((part, key) => {
    if (key % 2 === 0) return render ? emphasizeLabels(part) : part;
    const i = evidence.findIndex((e) => e.segmentId === part);
    if (i < 0) return "";
    return render ? render(evidence[i], i + 1, key) : `[${i + 1}]`;
  });
}

const AnswerBody = memo(function AnswerBody({
  text,
  evidence,
  jump,
}: {
  text: string;
  evidence?: Evidence[];
  jump: (source: Evidence) => void;
}) {
  // A streamed chunk can end halfway through a segment ID.
  const content = evidence
    ? text
    : text.replace(/\[[\da-f-]{36}\]|\[[\da-f-]{1,36}$/gi, "");
  return (
    <div className="qa-body" aria-live="off">
      {compiler(content, {
        wrapper: null,
        forceBlock: true,
        breaks: true,
        optimizeForStreaming: !evidence,
        disableFrontmatter: true,
        disableParsingRawHTML: true,
        disableAutoLink: true,
        slugify: () => "",
        overrides: {
          a: ({ children }: { children: ReactNode }) => children,
          img: ({ alt }: { alt?: string }) => alt,
        },
        renderRule(next, node, _, state) {
          if (
            node.type === RuleType.codeBlock ||
            node.type === RuleType.codeInline
          ) {
            const code = (
              <code key={state.key}>{numbered(node.text, evidence ?? [])}</code>
            );
            return node.type === RuleType.codeBlock ? (
              <pre key={state.key}>{code}</pre>
            ) : (
              code
            );
          }
          if (node.type === RuleType.table)
            return (
              <div className="qa-table" key={state.key}>
                {next()}
              </div>
            );
          if (node.type !== RuleType.text) return next();
          return (
            <Fragment key={state.key}>
              {numbered(node.text, evidence ?? [], (source, number, key) => (
                <button
                  key={key}
                  className="qa-citation"
                  aria-label={sourceLabel(source, number)}
                  title={source.quote}
                  onClick={() => jump(source)}
                >
                  [{number}]
                </button>
              ))}
            </Fragment>
          );
        },
      })}
    </div>
  );
});

export function MeetingAsk({
  state,
  initialScope,
  run,
  jump,
}: {
  state: State;
  initialScope: string;
  run: Bridge["invoke"];
  jump: (source: Evidence) => void;
}) {
  const [threads, setThreads] = useState<AskThread[]>([]);
  const [threadId, setThreadId] = useState("");
  const [turns, setTurns] = useState<AskTurn[]>([]);
  const [scope, setScope] = useState(initialScope);
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [dates, setDates] = useState(false);
  const [full, setFull] = useState(false);
  const [question, setQuestion] = useState("");
  const [progress, setProgress] = useState<AskProgress | null>(null);
  const [error, setError] = useState("");
  const [drawer, setDrawer] = useState(false);
  const [deleting, setDeleting] = useState("");
  const [copied, setCopied] = useState("");
  const [loading, setLoading] = useState(true);
  const generation = useRef(0);
  const sending = useRef<number | null>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const [pickProject, setPickProject] = useState(false);
  const feed = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const busy = pending(turns.at(-1));
  const projectId = scope.startsWith("project:") ? scope.slice(8) : null;
  const meetingId = scope.startsWith("meeting:") ? scope.slice(8) : null;
  const meeting = state.meetings.find((m) => m.id === meetingId);
  const valid = projectId
    ? state.projects.some((p) => p.id === projectId)
    : !!meeting;
  const scoped = state.meetings.filter((m) => {
    if (projectId ? m.projectId !== projectId : m.id !== meetingId)
      return false;
    const d = new Date(m.occurredAt ?? m.created);
    const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    return (!from || day >= from) && (!to || day <= to);
  });
  const scopeName = (s: AskScope) =>
    s.projectId
      ? state.projects.find((p) => p.id === s.projectId)?.name
      : state.meetings.find((m) => m.id === s.meetingId)?.title;
  const fail = (e: Error) => setError(e.message);
  function reset() {
    generation.current++;
    setThreadId("");
    setPickProject(false);
    setTurns([]);
    setProgress(null);
    setError("");
    setQuestion("");
    setDeleting("");
    setDrawer(false);
    setLoading(false);
    setFull(false);
    follow.current = true;
  }
  async function open(thread: AskThread) {
    reset();
    const token = generation.current;
    setLoading(true);
    setScope(scopeOf(thread));
    setFrom(thread.from);
    setTo(thread.to);
    setDates(!!(thread.from || thread.to));
    setThreadId(thread.id);
    try {
      const saved: AskTurn[] = await run({
        op: "ask.open",
        threadId: thread.id,
      });
      if (token === generation.current) setTurns(saved);
    } catch (e) {
      if (token === generation.current) fail(e as Error);
    } finally {
      if (token === generation.current) setLoading(false);
    }
  }
  const reload = () => run({ op: "ask.list" }).then(setThreads).catch(fail);
  useEffect(() => {
    const token = generation.current;
    void run({ op: "ask.list" })
      .then((list: AskThread[]) => {
        if (token !== generation.current) return;
        setThreads(list);
        const recent = list.find(
          (s) => !initialScope || initialScope === scopeOf(s),
        );
        if (recent) void open(recent);
        else setLoading(false);
      })
      .catch((e) => {
        fail(e);
        setLoading(false);
      });
    return () => {
      generation.current++;
    };
  }, []);
  // Only a request started before this view was opened has no progress callback here.
  useEffect(() => {
    if (!busy || !threadId || sending.current === generation.current) return;
    const token = generation.current;
    const timer = setTimeout(() => {
      void run({ op: "ask.open", threadId })
        .then((saved: AskTurn[]) => {
          if (token === generation.current) setTurns(saved);
        })
        .catch((e) => {
          if (token === generation.current) fail(e);
        });
    }, 1500);
    return () => clearTimeout(timer);
  }, [turns, threadId]);
  useLayoutEffect(() => {
    const el = feed.current;
    if (!follow.current || !el || !turns.length) return;
    // Keep the beginning of a long, non-streamed answer in view.
    const answer = el.lastElementChild?.querySelector(".answer");
    if (!busy && answer) {
      const top =
        answer.getBoundingClientRect().top - el.getBoundingClientRect().top;
      if (top > 12) {
        el.scrollTop += top - 12;
        return;
      }
    }
    el.scrollTop = el.scrollHeight;
  }, [turns, progress, busy]);
  async function send(text: string, all: boolean) {
    if (!valid || busy || loading || !text.trim()) return;
    if (from && to && from > to) {
      setError(t("开始日期不能晚于结束日期。"));
      return;
    }
    const id = threadId || crypto.randomUUID();
    const token = ++generation.current;
    sending.current = token;
    const turn: AskTurn = {
      id: crypto.randomUUID(),
      question: text.trim(),
      full: all,
      created: new Date().toISOString(),
      answer: null,
      error: null,
    };
    setThreadId(id);
    setQuestion("");
    setError("");
    setProgress(null);
    follow.current = true;
    setTurns([...turns, turn]);
    const promise = run(
      {
        op: "ask",
        threadId: id,
        question: turn.question,
        projectId,
        meetingId,
        from,
        to,
        full: all,
      },
      (value) => {
        if (token === generation.current) setProgress(value);
      },
    );
    void reload();
    try {
      const answer = await promise;
      if (token === generation.current)
        setTurns([...turns, { ...turn, answer }]);
    } catch (e) {
      if (token === generation.current)
        setTurns([...turns, { ...turn, error: (e as Error).message }]);
    } finally {
      if (token === generation.current) {
        setProgress(null);
        input.current?.focus();
      }
      void reload();
    }
  }
  async function remove(id: string) {
    await run({ op: "ask.delete", threadId: id });
    if (id === threadId) reset();
    setDeleting("");
    void reload();
  }
  function changeScope() {
    reset();
    if (!threadId) {
      setQuestion(question);
      setFull(full);
    }
  }
  function choose(next: string) {
    changeScope();
    setScope(next);
    setDates(false);
    setFrom("");
    setTo("");
  }
  function copy(turn: AskTurn) {
    const { text, evidence } = turn.answer!;
    const content = [
      numbered(text, evidence).join(""),
      ...evidence.map((e, i) => `[${i + 1}] ${e.quote}`),
    ].join("\n");
    void navigator.clipboard
      .writeText(content)
      .then(() => {
        setCopied(turn.id);
        setTimeout(() => setCopied(""), 1800);
      })
      .catch(fail);
  }
  return (
    <div
      className="qa-page"
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          setDrawer(false);
          setDeleting("");
        }
      }}
    >
      <header className="qa-heading">
        <h1>{t("有据问答")}</h1>
        <button
          className="qa-history-toggle"
          aria-expanded={drawer}
          onClick={() => setDrawer(!drawer)}
        >
          <Icon name="clock" />
          {t("对话历史")}
        </button>
        <button
          onClick={() => {
            reset();
            input.current?.focus();
          }}
        >
          <Icon name="plus" />
          {t("新建对话")}
        </button>
      </header>
      <div className="qa-layout">
        <section className="qa-chat">
          <div className="qa-scope">
            <div className="qa-source">
              <Icon name={meetingId ? "note" : "project"} />
              <select
                aria-label={pickProject ? t("选择项目") : t("会议范围")}
                value={valid ? scope : ""}
                onChange={(e) => choose(e.target.value)}
              >
                <option value="" disabled>
                  {pickProject ? t("选择项目") : t("选择会议或项目")}
                </option>
                <optgroup label={t("项目")}>
                  {state.projects.map((p) => (
                    <option key={p.id} value={`project:${p.id}`}>
                      {t("项目：")}
                      {p.name}
                    </option>
                  ))}
                </optgroup>
                {!pickProject && (
                  <optgroup label={t("会议")}>
                    {state.meetings.map((m) => (
                      <option key={m.id} value={`meeting:${m.id}`}>
                        {m.title}
                      </option>
                    ))}
                  </optgroup>
                )}
              </select>
            </div>
            <div className="qa-filters">
              <button
                aria-pressed={pickProject || (!!projectId && !dates)}
                disabled={
                  !projectId &&
                  !meeting?.projectId &&
                  state.projects.length === 0
                }
                onClick={() => {
                  const id = projectId || meeting?.projectId;
                  if (id) {
                    if (dates || !projectId) choose(`project:${id}`);
                  } else {
                    choose("");
                    setPickProject(!pickProject);
                  }
                }}
              >
                {t("整个项目")}
              </button>
              <button
                aria-pressed={dates}
                onClick={() => {
                  changeScope();
                  setDates(!dates);
                  setFrom("");
                  setTo("");
                }}
              >
                <Icon name="clock" />
                {t("指定日期")}
              </button>
            </div>
            {valid && (
              <span className="qa-count">
                {t("{p0} 场会议", { p0: scoped.length })}
              </span>
            )}
            {dates && (
              <div className="qa-dates">
                <label>
                  {t("开始日期")}
                  <input
                    type="date"
                    value={from}
                    onChange={(e) => {
                      changeScope();
                      setFrom(e.target.value);
                    }}
                  />
                </label>
                <label>
                  {t("结束日期")}
                  <input
                    type="date"
                    min={from || undefined}
                    value={to}
                    onChange={(e) => {
                      changeScope();
                      setTo(e.target.value);
                    }}
                  />
                </label>
              </div>
            )}
          </div>
          <div
            className="qa-feed"
            ref={feed}
            onScroll={(e) => {
              const el = e.currentTarget;
              follow.current =
                el.scrollHeight - el.clientHeight - el.scrollTop < 64;
            }}
          >
            {!loading && !turns.length && (
              <div className="qa-welcome">
                <span className="qa-mark">
                  <Icon name="ask" />
                </span>
                <h2>{t("想从会议中了解什么？")}</h2>
                <p>
                  {!state.meetings.length
                    ? t("先创建会议并保存转录，即可开始有据问答。")
                    : !valid
                      ? t("选择一场会议或整个项目，回答可追溯到发言原文。")
                      : t("可以接着追问，也可以点击回答下方的引用回看原文。")}
                </p>
                <div className="qa-prompts">
                  {[
                    ["clock", t("最近有哪些进展和变化？")],
                    ["check", t("做出了哪些决定？")],
                    ["note", t("还有哪些待办，分别由谁负责？")],
                  ].map(([icon, prompt]) => (
                    <button
                      key={prompt}
                      onClick={() => {
                        setQuestion(prompt);
                        input.current?.focus();
                      }}
                    >
                      <Icon name={icon} />
                      {prompt}
                      <Icon name="arrow" />
                    </button>
                  ))}
                </div>
              </div>
            )}
            {turns.map((turn) => (
              <div className="qa-turn" key={turn.id}>
                <div className="qa-question">{turn.question}</div>
                <article className="answer">
                  <div className="qa-byline">
                    <Icon name="ask" />
                    <strong>{t("有据问答")}</strong>
                    <time dateTime={turn.created}>{time(turn.created)}</time>
                    {turn.full && <span>{t("逐段核对")}</span>}
                    {turn.answer && (
                      <button onClick={() => copy(turn)}>
                        <Icon name={copied === turn.id ? "check" : "copy"} />
                        {copied === turn.id ? t("已复制") : t("复制")}
                      </button>
                    )}
                  </div>
                  {turn.answer ? (
                    <>
                      <AnswerBody
                        text={turn.answer.text}
                        evidence={turn.answer.evidence}
                        jump={jump}
                      />
                      {turn.answer.evidence.length > 0 && (
                        <div className="evidence">
                          {turn.answer.evidence.map((source, i) => (
                            <button
                              key={i}
                              title={source.quote}
                              onClick={() => jump(source)}
                            >
                              <strong>{sourceLabel(source, i + 1)}</strong>
                              <span>{source.quote}</span>
                              <Icon name="chevron" />
                            </button>
                          ))}
                        </div>
                      )}
                      <small>{localizeMessage(turn.answer.coverage)}</small>
                    </>
                  ) : turn.error ? (
                    <div className="qa-failed">
                      <span>{localizeMessage(turn.error)}</span>
                      <button
                        disabled={busy || !valid}
                        onClick={() => void send(turn.question, turn.full)}
                      >
                        {t("重试")}
                      </button>
                    </div>
                  ) : (
                    <div role="status" className="qa-progress">
                      <strong>
                        {progress?.preview
                          ? t("正在生成回答，尚未完成核验…")
                          : progress?.stage === "merge"
                            ? t("正在汇总各批回答…")
                            : progress
                              ? t("正在核对会议依据")
                              : t("正在检索与核对…")}
                      </strong>
                      {progress?.preview && (
                        <AnswerBody text={progress.preview} jump={jump} />
                      )}
                      {progress && (
                        <small>
                          {t("已选 {p0} 个片段，本轮已完成 {p1}/{p2} 批", {
                            p0: progress.segments,
                            p1: progress.completed,
                            p2: progress.total,
                          })}
                        </small>
                      )}
                    </div>
                  )}
                </article>
              </div>
            ))}
          </div>
          <div className="qa-bottom">
            {error && (
              <p role="alert" className="warning">
                {localizeMessage(error)}
              </p>
            )}
            {threadId && !valid && (
              <p className="warning">
                {t("此范围已不可用，仍可查看历史回答。")}
              </p>
            )}
            <form
              className="qa-composer"
              onSubmit={(e) => {
                e.preventDefault();
                void send(question, full);
              }}
            >
              <textarea
                ref={input}
                aria-label={t("你的问题")}
                maxLength={4000}
                rows={2}
                value={question}
                onChange={(e) => setQuestion(e.target.value)}
                placeholder={
                  turns.length
                    ? t("继续追问，或提出新的问题…")
                    : t("例如：这个项目的技术方案发生过哪些变化？")
                }
                onKeyDown={(e) => {
                  if (
                    e.key === "Enter" &&
                    !e.shiftKey &&
                    !e.nativeEvent.isComposing &&
                    e.keyCode !== 229
                  ) {
                    e.preventDefault();
                    e.currentTarget.form?.requestSubmit();
                  }
                }}
              />
              <div className="qa-actions">
                <label className="checkbox">
                  <input
                    type="checkbox"
                    checked={full}
                    onChange={(e) => setFull(e.target.checked)}
                  />
                  {t("逐段核对全部原文（较慢）")}
                </label>
                <span>Shift + Enter {t("换行")}</span>
                <button
                  className="primary"
                  aria-label={t("✧ 查询原文并回答")}
                  disabled={!valid || busy || loading || !question.trim()}
                >
                  {busy ? t("核对中") : t("发送")}
                  <Icon name="arrow" />
                </button>
              </div>
            </form>
            <p className="qa-local">
              <Icon name="shield" />
              {t(
                "对话历史保存在本地会议库。追问时，最多附带最近三轮问答的节选。",
              )}
            </p>
          </div>
        </section>
        {drawer && (
          <button
            className="qa-shade"
            aria-label={t("关闭")}
            onClick={() => setDrawer(false)}
          />
        )}
        <aside
          className={`qa-history ${drawer ? "is-open" : ""}`}
          aria-label={t("对话历史")}
        >
          <header>
            <Icon name="clock" />
            <h2>{t("对话历史")}</h2>
            <span>{threads.length}</span>
            <button
              className="qa-history-toggle"
              onClick={() => setDrawer(false)}
            >
              {t("关闭")}
            </button>
          </header>
          {!threads.length && (
            <div className="qa-no-history">
              <Icon name="workspace" />
              <strong>{t("还没有对话")}</strong>
              <p>{t("第一条提问会保存在这里，之后可以随时继续。")}</p>
            </div>
          )}
          <div className="qa-threads">
            {threads.map((s, i) => (
              <div key={s.id}>
                {(!i || date(threads[i - 1].updated) !== date(s.updated)) && (
                  <div className="qa-day">
                    {new Date(s.updated).toDateString() ===
                    new Date().toDateString()
                      ? t("今天")
                      : date(s.updated)}
                  </div>
                )}
                <div
                  className={`qa-entry ${s.id === threadId ? "selected" : ""}`}
                >
                  <button
                    className="qa-open"
                    aria-current={s.id === threadId ? "true" : undefined}
                    onClick={() => void open(s)}
                  >
                    <strong>{s.title}</strong>
                    <span>
                      {scopeName(s) ?? t("范围不可用")} ·{" "}
                      {t("{p0} 轮", { p0: s.count })}
                    </span>
                  </button>
                  <button
                    className="qa-remove"
                    aria-label={t("删除对话")}
                    onClick={() => setDeleting(s.id)}
                  >
                    <Icon name="trash" />
                  </button>
                </div>
                {deleting === s.id && (
                  <div className="qa-confirm">
                    <p>{t("删除这段对话及所有问答？")}</p>
                    <button onClick={() => setDeleting("")}>{t("取消")}</button>
                    <button onClick={() => void remove(s.id).catch(fail)}>
                      {t("确认删除")}
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>
        </aside>
      </div>
    </div>
  );
}
