import { analysisIsStale } from "./minutes";
import {
  BriefSchema,
  type Analysis,
  type Claim,
  type Job,
  type Meeting,
} from "./types";

export function checkedBrief(
  meeting: Meeting,
  analysis: Analysis | undefined,
  jobs: Job[],
) {
  if (!analysis || !hasBasicMinutes(meeting, analysis)) return;
  const job = jobs.findLast(
    (j) =>
      j.kind === "synthesize" &&
      j.meetingId === meeting.id &&
      j.version === meeting.version &&
      j.sourceAnalysisId === analysis.id,
  );
  if (job?.status !== "failed" || !job.brief) return;
  const parsed = BriefSchema.safeParse(job.brief);
  if (!parsed.success) return;
  const { items, missing, rejected, rejectedSources = [] } = parsed.data;
  const references = [...new Set([...missing, ...rejectedSources])];
  const covered = new Set(items.flatMap((item) => item.point.sourceIndices));
  if ([...covered, ...references].some((i) => i >= analysis.claims.length))
    return;
  const pending = analysis.claims.flatMap((c, i) =>
    !covered.has(i) && (c.kind === "decision" || c.kind === "todo") ? [i] : [],
  );
  return { items, rejected, missing, pending, references };
}

export function hasBasicMinutes(meeting: Meeting, analysis?: Analysis) {
  return (
    !!analysis?.claims.length &&
    !analysis.minutes?.length &&
    !analysisIsStale(meeting, analysis)
  );
}

export function minutesKind(meeting: Meeting, jobs: Job[]) {
  const latest = meeting.analyses.at(-1);
  if (!latest || analysisIsStale(meeting, latest)) return;
  const minutes = latest.minutes?.at(-1);
  if (minutes)
    return minutes.resolutions?.some((r) => r.status === "pending")
      ? "pending"
      : "ready";
  if (checkedBrief(meeting, latest, jobs)) return "brief";
  if (hasBasicMinutes(meeting, latest)) return "basic";
}

// A read-only view of the detailed analysis. Keep original indices for citations.
export function basicMinutes(meeting: Meeting, analysis: Analysis) {
  if (!hasBasicMinutes(meeting, analysis)) return [];
  const groups: Record<Claim["kind"] | "visualSource", number[]> = {
    summary: [],
    decision: [],
    todo: [],
    topic: [],
    suggestion: [],
    visualSource: [],
  };
  analysis.claims.forEach((claim, index) => {
    const visualOnly = claim.evidence.every((e) => e.frameId);
    groups[visualOnly ? "visualSource" : claim.kind].push(index);
  });
  return (Object.keys(groups) as (keyof typeof groups)[])
    .filter((kind) => groups[kind].length)
    .map((kind) => ({ kind, indices: groups[kind] }));
}
