import { z } from "zod";
import { minutesPoints } from "../shared/minutes";
import {
  MinutesPointSchema,
  MinutesResolutionSchema,
  type Analysis,
  type Meeting,
  type MinutesContent,
  type MinutesPoint,
} from "../shared/types";

const terms = (text: string) =>
  new Set(
    Array.from(
      text.toLowerCase().matchAll(/(?=(\p{Script=Han}{2}))|[a-z0-9_-]{3,}/gu),
      (m) => m[1] ?? m[0],
    ),
  );

// Ordinary edits can cite only reviewed claims. Additional speech has a
// separate, independently checked path when the two reviews conflict.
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

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

// Keep nearby context and more distant mentions of the same subject. Matching
// words and speaker identity rank candidates only. Neither proves a claim.
function relatedSpeech(
  meeting: Meeting,
  claim: Analysis["claims"][number],
  budget: number,
) {
  const anchors = new Set(claim.evidence.map((e) => e.segmentId));
  const nearby = new Set<string>();
  const speakers = new Set<string>();
  meeting.segments.forEach((s, i) => {
    if (!anchors.has(s.id)) return;
    speakers.add(s.speaker);
    for (const n of meeting.segments.slice(Math.max(0, i - 3), i + 4))
      nearby.add(n.id);
  });
  const topic = terms(
    [claim.text, ...claim.evidence.map((e) => e.quote)].join(" "),
  );
  const ranked = meeting.segments
    .flatMap(({ id, speaker, text, start }) => {
      if (
        !text.trim() ||
        text.length > 2000 ||
        claim.evidence.some((e) => e.segmentId === id && e.quote === text)
      )
        return [];
      const overlap = [...terms(text)].filter((word) => topic.has(word)).length;
      if (!nearby.has(id) && !overlap) return [];
      const score =
        (nearby.has(id) ? 8 : 0) +
        (speakers.has(speaker) ? 2 : 0) +
        Math.min(6, overlap);
      return [{ score, segment: { id, speaker, start, text } }];
    })
    .sort((a, b) => b.score - a.score);
  const result = [];
  for (const { segment } of ranked) {
    const size = bytes(segment) + 1;
    if (size > budget) continue;
    result.push(segment);
    budget -= size;
    if (result.length === 12) break;
  }
  return result.sort((a, b) => a.start - b.start);
}

// Reconcile one disputed source in the current version only. Keep the native
// weekly entry shape so the normal speaker and template checks still run.
export async function reconcileSource(
  meeting: Meeting,
  analysis: Analysis,
  sourceIndex: number,
  draft: MinutesContent | { overview: MinutesPoint[]; entries: MinutesPoint[] },
  issues: { support?: string; coverage?: string; pendingOnly: boolean },
  inputBudget: number,
  call: (
    stage: string,
    instruction: string,
    data: Record<string, unknown>,
    validate: (v: unknown) => void,
  ) => Promise<unknown>,
  checkDraft: (value: unknown) => MinutesContent,
) {
  const claim = analysis.claims[sourceIndex];
  const list = (value: typeof draft) =>
    "entries" in value
      ? [...value.overview, ...value.entries]
      : minutesPoints(value).map((p) => p.point);
  const points = list(draft).flatMap((p, index) =>
    p.sourceIndices.includes(sourceIndex)
      ? [{ ...p, index, overview: index < draft.overview.length }]
      : [],
  );
  if (!points.length) return "unrelated";
  const byId = new Map(meeting.segments.map((s) => [s.id, s]));
  const withSpeaker = (e: (typeof claim.evidence)[number]) => ({
    ...e,
    speaker: e.segmentId ? byId.get(e.segmentId)?.speaker : undefined,
  });
  const fact = { ...claim, evidence: claim.evidence.map(withSpeaker) };
  const data = { fact, issues, points };
  const remaining = inputBudget - bytes(data) - 100;
  if (remaining < 0) return;
  const candidates = relatedSpeech(meeting, claim, remaining).filter(
    (s) =>
      !("entries" in draft) ||
      fact.evidence.some((e) => e.speaker === s.speaker),
  );
  const schema = MinutesResolutionSchema.pick({
    status: true,
    text: true,
  }).extend({
    segmentIds: z
      .array(z.string().refine((id) => candidates.some((s) => s.id === id)))
      .max(4),
    edits: z
      .array(
        z.object({
          index: z.number().int(),
          text: MinutesPointSchema.shape.text.nullable(),
        }),
      )
      .length(points.length),
  });
  const parse = (v: unknown) => {
    if (
      z
        .object({ status: z.literal("unrelated") })
        .strict()
        .safeParse(v).success
    )
      return;
    const { status, text, segmentIds, edits } = schema.parse(v);
    const next = structuredClone(draft);
    const all = list(next);
    const removed = new Set<MinutesPoint>();
    for (const p of points) {
      const edit = edits.find((e) => e.index === p.index);
      if (!edit) throw new Error("复核须逐项处理引用该依据的纪要条目");
      if (edit.text) all[p.index].text = edit.text;
      else {
        if (
          p.overview ||
          p.sourceIndices.length !== 1 ||
          !points.some(
            (q) =>
              !q.overview && edits.some((e) => e.index === q.index && e.text),
          )
        )
          throw new Error("只能合并有其他正文保留的重复单项");
        removed.add(all[p.index]);
      }
    }
    if ("entries" in next)
      next.entries = next.entries.filter((p) => !removed.has(p));
    else {
      const prune = (sections: MinutesContent["sections"]) => {
        for (const section of sections) {
          section.items = section.items.filter((p) => !removed.has(p));
          prune(section.children);
        }
      };
      prune(next.sections);
    }
    const content = checkDraft(next);
    const body = minutesPoints(content).filter(
      (p) => p.headings.length && p.point.sourceIndices.includes(sourceIndex),
    );
    if (new Set(body.map((p) => p.point.text)).size !== body.length)
      throw new Error("复核后仍有重复的纪要条目");
    const evidence = [...new Set(segmentIds)].map((segmentId) => ({
      segmentId,
      quote: byId.get(segmentId)!.text,
    }));
    return { next, resolution: { sourceIndex, status, text, evidence } };
  };
  const verdict = z.object({ supported: z.boolean() });
  for (const conservative of issues.pendingOnly ? [true] : [false, true]) {
    const result = parse(
      await call(
        "reconcile",
        'Resolve a conflict between a reviewed fact and its verbatim evidence. Issues are hints only. If this is an ordinary omission or unrelated edit, return {"status":"unrelated"}. Otherwise return {"status":"corrected|disagreement|pending","text":"revised fact","segmentIds":[],"edits":[{"index":0,"text":"revised point"}]}. Cite ONLY candidate IDs needed in addition to the original evidence. Check object, speaker, timing, metric, units and conditions. Never infer from matching numbers or proximity. Preserve both sides of genuine disagreement with attribution. For ambiguous evidence omit the disputed detail and explicitly identify what needs confirmation in text and the body. Preserve every other clause, commitment and qualification. Edit every listed index including overview. Use null text only to merge a duplicate single-source body point into another retained body point. ' +
          (conservative
            ? "Only a pending statement with no disputed assertion is allowed."
            : ""),
        { ...data, candidates },
        parse,
      ),
    );
    if (!result) return conservative ? undefined : "unrelated";
    if (conservative && result.resolution.status !== "pending") return;
    const { status, text, evidence } = result.resolution;
    const review = {
      status,
      text,
      originalText: claim.text,
      kind: claim.kind,
      owner: claim.owner,
      due: claim.due,
      evidence: [...claim.evidence, ...evidence].map(withSpeaker),
    };
    if (bytes(review) > inputBudget) return;
    const checked = await call(
      "verifyResolution",
      'Independently verify the revised fact from these quotes alone. Return {"supported":true} only if all claims, attribution, units and conditions are directly supported and additional quotes refer to the same subject and scope. Reject inferred links and ambiguous precision. Disagreement must preserve both positions. Pending must state what is uncertain without asserting the contested detail. Compare against originalText only to detect lost scope, never as evidence. Reject omitted supported qualifications, weakened commitments, or changes to actions, owners, deadlines or decisions, even for pending. Otherwise return {"supported":false}.',
      review,
      (v) => verdict.parse(v),
    );
    if (verdict.parse(checked).supported) return result;
    if (status === "pending") return;
  }
}
