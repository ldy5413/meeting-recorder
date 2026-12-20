import type { Analysis, Meeting } from "../shared/types";

// Matching is local. Only reviewed claims are eligible citations; a nearby
// transcript line or frame by itself never becomes a new source.
export function relatedClaimsForMinutes(
  meeting: Meeting,
  analysis: Analysis,
  cited: number[],
  reason: string,
  text: string,
  agenda: { sourceIndices: number[] }[],
) {
  const related = new Set(
    agenda
      .filter((t) => t.sourceIndices.some((i) => cited.includes(i)))
      .flatMap((t) => t.sourceIndices),
  );
  const positions = new Map(meeting.segments.map((s, i) => [s.id, i]));
  const neighbors = new Set<string>();
  const frames = new Set<string>();
  for (const index of cited) {
    for (const e of analysis.claims[index].evidence) {
      if (e.frameId) frames.add(e.frameId);
      const pos = e.segmentId && positions.get(e.segmentId);
      if (typeof pos !== "number") continue;
      for (const s of meeting.segments.slice(Math.max(0, pos - 3), pos + 4))
        neighbors.add(s.id);
    }
  }
  const terms = (text: string) =>
    new Set(
      Array.from(
        text.toLowerCase().matchAll(/(?=(\p{Script=Han}{2}))|[a-z0-9_-]{3,}/gu),
        (m) => m[1] ?? m[0],
      ),
    );
  // Match the full topic, but prioritize disputed words absent from the
  // existing quotes. Only a candidate's original quotes can earn that bonus.
  const wanted = terms(text);
  const disputed = terms(reason);
  const existing = terms(
    cited
      .flatMap((i) => analysis.claims[i].evidence.map((e) => e.quote))
      .join(" "),
  );
  const gaps = [...wanted].filter((t) => disputed.has(t) && !existing.has(t));
  const topic = [...new Set([...wanted, ...disputed])];
  const ranked = analysis.claims
    .flatMap((c, index) => {
      if (cited.includes(index) || c.kind === "decision" || c.kind === "todo")
        return [];
      const close = c.evidence.some((e) =>
        e.segmentId
          ? neighbors.has(e.segmentId)
          : !!e.frameId && frames.has(e.frameId),
      );
      const words = terms(c.evidence.map((e) => e.quote).join(" "));
      const matches = gaps.filter((t) => words.has(t)).length;
      for (const t of terms(c.text)) words.add(t);
      const score =
        topic.filter((t) => words.has(t)).length +
        (close ? 3 : 0) +
        (related.has(index) ? 2 : 0);
      return matches || score >= 2 ? [{ index, score, matches }] : [];
    })
    .sort((a, b) => b.score - a.score);
  // Keep context candidates even when several screens repeat the same phrase.
  const focused = ranked
    .filter((r) => r.matches)
    .sort((a, b) => b.matches - a.matches)
    .slice(0, 3);
  return [...new Set([...focused, ...ranked.slice(0, 6)].map((r) => r.index))];
}
