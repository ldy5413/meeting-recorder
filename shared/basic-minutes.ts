import { analysisIsStale } from "./minutes";
import type { Analysis, Claim, Meeting } from "./types";

export function hasBasicMinutes(meeting: Meeting, analysis?: Analysis) {
  return (
    !!analysis?.claims.length &&
    !analysis.minutes?.length &&
    !analysisIsStale(meeting, analysis)
  );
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
