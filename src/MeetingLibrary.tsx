import { count, uiLocale, t } from "./i18n";
import { useEffect, useState } from "react";
import type { Meeting, State } from "../shared/types";
import { speakerCount } from "../shared/speakers";
import { Icon, PageHeading } from "./AppShell";
import { currentMinutes } from "../shared/minutes";
import {
  durationOf,
  formatTime,
  inProject,
  meetingStatus,
} from "./meeting-model";

export function MeetingLibrary({
  state,
  project,
  query,
  setQuery,
  open,
  create,
  importMedia,
  tracking,
  ask,
  trash,
}: {
  state: State;
  project: string;
  query: string;
  setQuery: (s: string) => void;
  open: (m: Meeting) => void;
  create: () => void;
  importMedia: () => void;
  tracking: () => void;
  ask: () => void;
  trash: () => void;
}) {
  const [filter, setFilter] = useState("all");
  const [limit, setLimit] = useState(50);
  useEffect(() => setLimit(50), [query]);
  const meetings = state.meetings
    .filter((m) => inProject(m, project))
    .sort(
      (a, b) =>
        Date.parse(b.occurredAt ?? b.created) -
        Date.parse(a.occurredAt ?? a.created),
    );
  const filtered = meetings.filter(
    (m) =>
      m.title.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()) &&
      (filter === "all" ||
        (filter === "ready" ? m.segments.length > 0 : !m.segments.length)),
  );
  const onboarding = !meetings.length && !query.trim();
  const featured = !query.trim() && filter === "all" ? meetings[0] : undefined;
  const overview = featured
    ? currentMinutes(featured)
        ?.content.overview.map((p) => p.text)
        .join(" ")
    : undefined;
  // Group adjacent segments for large meetings without dropping their durations.
  const timeline =
    featured?.segments.reduce<number[]>((parts, segment, index) => {
      const bucket = Math.floor(
        index / Math.max(1, Math.ceil(featured.segments.length / 32)),
      );
      parts[bucket] = (parts[bucket] ?? 0) + segment.end - segment.start;
      return parts;
    }, []) ?? [];
  const title =
    project === "unassigned"
      ? t("未归入项目")
      : (state.projects.find((p) => p.id === project)?.name ?? t("会议库"));
  return (
    <>
      <PageHeading title={title} description={t("把讨论留存，把下一步理清。")}>
        {project && project !== "unassigned" && (
          <button onClick={tracking}>
            <Icon name="layers" />
            {t("项目记忆")}
          </button>
        )}
        <button className="btn" onClick={trash}>
          <Icon name="trash" />
          {t("最近删除")}
        </button>
        {!onboarding && (
          <button className="btn primary" onClick={importMedia}>
            <Icon name="upload" />
            {t("导入音视频")}
          </button>
        )}
      </PageHeading>
      <div className="content-container library-page">
        {onboarding ? (
          <>
            <section className="library-hero library-empty">
              <div className="featured-kicker">
                <Icon name="wave" />
                {t("会议手记")}
              </div>
              <h2>
                <span>{t("从一次会议，")}</span> {t("到持续推进的项目。")}
              </h2>
              <p>{t("录下讨论，校对原文，整理决策与待办。")}</p>
              <button className="hero-action" onClick={create}>
                {t("＋ 创建第一场会议")}
                <Icon name="arrow" />
              </button>
            </section>
            <section className="library-onboarding">
              <button onClick={importMedia} aria-label={t("导入音视频")}>
                <span className="file-icon">
                  <Icon name="upload" />
                </span>
                <strong>{t("导入音视频")}</strong>
                <small>
                  {t("录音与录像归入同一场会议，背景和关键词随会议保存。")}
                </small>
                <Icon name="arrow" />
              </button>
              <button onClick={tracking} aria-label={t("查看项目记忆")}>
                <span className="file-icon">
                  <Icon name="check" />
                </span>
                <strong>{t("项目记忆")}</strong>
                <small>
                  {t(
                    "核实已有原文的待办和决策，项目记忆会随会议分析自动更新。",
                  )}
                </small>
                <Icon name="arrow" />
              </button>
              <button onClick={ask} aria-label={t("向会议提问")}>
                <span className="file-icon">
                  <Icon name="ask" />
                </span>
                <strong>{t("向会议提问")}</strong>
                <small>{t("在会议之间寻找答案，也保留每一条依据。")}</small>
                <Icon name="arrow" />
              </button>
            </section>
          </>
        ) : (
          <>
            {featured && (
              <section
                className="library-hero featured-meeting"
                aria-label={t("会议速览")}
              >
                <div className="featured-kicker">
                  <Icon name="wave" />
                  {t("会议速览")}
                </div>
                <h2 title={featured.title}>{featured.title}</h2>
                <div className="featured-meta">
                  <Icon name="clock" />
                  {new Date(
                    featured.occurredAt ?? featured.created,
                  ).toLocaleString(uiLocale(), {
                    dateStyle: "medium",
                    timeStyle: "short",
                  })}
                  <span>·</span>
                  <span className="featured-project">
                    {state.projects.find((p) => p.id === featured.projectId)
                      ?.name ?? t("未归入项目")}
                  </span>
                  {!!featured.segments.length && (
                    <> · {count("speaker", speakerCount(featured.segments))}</>
                  )}
                </div>
                <p className="featured-excerpt">
                  {overview ||
                    (featured.segments[0]
                      ? `「${featured.segments[0].text}」`
                      : meetingStatus(featured, state.jobs).text)}
                </p>
                <div className="featured-footer">
                  <button
                    className="hero-action"
                    onClick={() => open(featured)}
                  >
                    {t("打开会议")}
                    <Icon name="arrow" />
                  </button>
                  {!!timeline.length && (
                    <div className="featured-time">
                      <span>
                        {t("转录覆盖时长")}{" "}
                        <b className="num">
                          {formatTime(durationOf(featured))}
                        </b>{" "}
                        · {count("segment", featured.segments.length)}
                      </span>
                      <div
                        className="featured-timeline"
                        role="img"
                        aria-label={t("{p0} 段原文的时长分布", {
                          p0: featured.segments.length,
                        })}
                      >
                        {timeline.map((duration, index) => (
                          <span
                            key={index}
                            title={formatTime(duration)}
                            style={{ flex: Math.max(0.1, duration) }}
                          />
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              </section>
            )}
            <section className="library-list" aria-label={t("会议列表")}>
              <div className="library-tools">
                <h2>
                  {t("会议列表")}{" "}
                  <span className="count num">{filtered.length}</span>
                </h2>
                <div
                  className="segmented"
                  role="group"
                  aria-label={t("会议状态筛选")}
                >
                  {[
                    ["all", t("全部会议")],
                    ["ready", t("已有转录")],
                    ["empty", t("待处理")],
                  ].map(([value, label]) => (
                    <button
                      key={value}
                      className={filter === value ? "active" : ""}
                      aria-pressed={filter === value}
                      onClick={() => {
                        setFilter(value);
                        setLimit(50);
                      }}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
              <div className="log-list">
                <div className="log-heading">
                  <span>{t("会议名称")}</span>
                  <span>{t("所属项目")}</span>
                  <span>{t("处理状态")}</span>
                  <span>{t("时长")}</span>
                </div>
                {filtered.slice(0, limit).map((m) => {
                  const status = meetingStatus(m, state.jobs);
                  const video = m.video && m.mediaType !== "audio";
                  return (
                    <button
                      className="meeting-row"
                      key={m.id}
                      onClick={() => open(m)}
                    >
                      <span className="meeting-name">
                        <span
                          className={`file-icon ${video ? "video" : m.audio ? "audio" : ""}`}
                        >
                          <Icon
                            name={video ? "video" : m.audio ? "wave" : "note"}
                          />
                        </span>
                        <span>
                          <strong>{m.title}</strong>
                          <small>
                            {new Date(
                              m.occurredAt ?? m.created,
                            ).toLocaleDateString(uiLocale())}{" "}
                            · {count("segment", m.segments.length)}
                          </small>
                        </span>
                      </span>
                      <span className="meeting-project">
                        {state.projects.find((p) => p.id === m.projectId)
                          ?.name ?? t("未归入项目")}
                      </span>
                      <span className={`status ${status.tone}`}>
                        {status.text}
                      </span>
                      <span className="num meeting-duration">
                        {durationOf(m)
                          ? formatTime(durationOf(m))
                          : m.video?.duration
                            ? formatTime(m.video.duration)
                            : "—"}
                      </span>
                    </button>
                  );
                })}
              </div>
              {!filtered.length && (
                <div className="empty-state">
                  <h3>{t("没有匹配的会议")}</h3>
                  <p>{t("试试其他名称或处理状态。")}</p>
                  <button
                    onClick={() => {
                      setQuery("");
                      setFilter("all");
                    }}
                  >
                    {t("清除筛选")}
                  </button>
                </div>
              )}
              {filtered.length > limit && (
                <button onClick={() => setLimit((n) => n + 50)}>
                  {t("加载更多会议")}
                </button>
              )}
              <footer className="library-footer">
                <span>{count("meeting", filtered.length)}</span>
                <span>
                  {t("本地会议库 ·")} {count("project", state.projects.length)}
                </span>
              </footer>
            </section>
          </>
        )}
      </div>
    </>
  );
}
