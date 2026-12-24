import { localizeMessage, t } from "./i18n";
import { checkedBrief, hasBasicMinutes } from "../shared/basic-minutes";
import { currentMinutes } from "../shared/minutes";
import type { Job, Meeting, State } from "../shared/types";

export const durationOf = (meeting: Meeting) =>
  meeting.segments.reduce((end, segment) => Math.max(end, segment.end), 0);
export const formatTime = (seconds: number) =>
  `${Math.floor(seconds / 60)
    .toString()
    .padStart(2, "0")}:${Math.floor(seconds % 60)
    .toString()
    .padStart(2, "0")}`;
export const inProject = (meeting: Meeting, project: string) =>
  !project ||
  (project === "unassigned"
    ? !meeting.projectId
    : meeting.projectId === project);
export function meetingStatus(meeting: Meeting, jobs: State["jobs"]) {
  if (meeting.status === "recording")
    return { text: t("录制中"), tone: "pending" };
  if (meeting.capture?.status === "finalizing")
    return { text: t("整理录像中"), tone: "pending" };
  if (meeting.capture?.status === "failed")
    return { text: t("录像待恢复"), tone: "failed" };
  const tasks = jobs.filter((j) => j.meetingId === meeting.id);
  const active = tasks.find(
    (j) => j.status === "running" || j.status === "queued",
  );
  if (active)
    return {
      text:
        active.status === "queued"
          ? t("排队中")
          : active.kind === "synthesize"
            ? t("正在提炼纪要")
            : t("处理中"),
      tone: "pending",
    };
  const minutes = currentMinutes(meeting);
  if (minutes?.resolutions?.some((r) => r.status === "pending"))
    return { text: t("纪要待确认"), tone: "pending" };
  if (minutes) return { text: t("已有纪要"), tone: "ready" };
  if (checkedBrief(meeting, meeting.analyses.at(-1), tasks))
    return { text: t("精简版纪要"), tone: "ready" };
  if (hasBasicMinutes(meeting, meeting.analyses.at(-1)))
    return { text: t("基础版纪要"), tone: "ready" };
  if (meeting.status === "interrupted")
    return { text: t("录制曾中断"), tone: "pending" };
  if (meeting.segments.length) return { text: t("已有转录"), tone: "ready" };
  if (tasks.at(-1)?.status === "failed")
    return {
      text: meeting.audio ? t("录制已保存") : t("处理失败"),
      tone: "failed",
    };
  if (tasks.at(-1)?.status === "cancelled")
    return { text: t("任务已取消"), tone: "pending" };
  return {
    text: meeting.audio ? t("待转录") : t("待录制 / 导入"),
    tone: "pending",
  };
}
export function visibleJobs(meeting: Meeting, jobs: Job[]) {
  const tasks = jobs.filter((job) => job.meetingId === meeting.id);
  const active = tasks.filter(
    (job) => job.status === "running" || job.status === "queued",
  );
  if (active.length) return active;
  return tasks
    .slice(-3)
    .filter(
      (job, i, recent) =>
        job.status !== "complete" &&
        job.version === meeting.version &&
        !recent
          .slice(i + 1)
          .some(
            (next) =>
              next.kind === job.kind &&
              next.sourceAnalysisId === job.sourceAnalysisId,
          ),
    );
}

export function jobFailureHint(meeting: Meeting, job: Job) {
  const error = job.error ?? "";
  if (/ENOSPC|磁盘空间不足/.test(error)) return t("请释放磁盘空间后重试。");
  if (/HTTP (401|403)\b/.test(error)) return t("请在服务设置中检查访问凭据。");
  if (
    /^(请先在.*确认|请配置分析模型|本地转写组件不完整|无法连接转录服务|转录版本已改变|详细分析已过期|无法确定音频主语言|视觉模型配置已改变|会议资料已改变|服务配置已改变)/.test(
      error,
    )
  )
    return localizeMessage(error);
  if (job.kind === "synthesize") {
    const source = meeting.analyses.find((a) => a.id === job.sourceAnalysisId);
    if (checkedBrief(meeting, source, [job]))
      return t("精简版纪要可用，完整提炼尚未通过。");
    if (hasBasicMinutes(meeting, source))
      return t("基础版纪要可用，可重试提炼。");
    if (source?.minutes?.length) return t("已有纪要仍可查看，可重试提炼。");
  }
  if (meeting.segments.length) return t("转录已保存，可从上次进度重试。");
  return meeting.audio ? t("录制已保存，可重试处理。") : t("处理失败");
}

export function pendingProposals(state: State, project: string) {
  return state.meetings
    .filter((m) => !m.deletedAt && !!m.projectId && inProject(m, project))
    .flatMap((meeting) => {
      const analysis = meeting.analyses.at(-1);
      if (
        !analysis ||
        analysis.version !== meeting.version ||
        (analysis.visual &&
          analysis.visual.revision !== meeting.video?.revision)
      )
        return [];
      return analysis.claims.flatMap((claim, index) =>
        ["todo", "decision"].includes(claim.kind) &&
        !analysis.acceptedIndices?.includes(index) &&
        (!claim.targetId ||
          !analysis.recordVersions ||
          state.records.some(
            (r) =>
              r.id === claim.targetId &&
              r.projectId === meeting.projectId &&
              analysis.recordVersions![r.id] === r.version,
          ))
          ? [{ meeting, analysis, claim, index }]
          : [],
      );
    });
}
