import { analysisIsStale, minutesPoints } from "../shared/minutes";
import type {
  AskTurn,
  Evidence,
  Meeting,
  RecordItem,
  Segment,
} from "../shared/types";

const segmenter = new Intl.Segmenter("zh", { granularity: "word" });
const filler = new Set(
  `这个 这次 本次 这场 最近 目前 最新 现在 会议 项目 讨论 问题 情况 内容 一下 什么 什么时候 哪些 如何 怎么 是否 关于 发生 请问 请用 回答 中文 英文 历史 综述 总结 变化 进展 主要 具体 提到 介绍 今天 做得
   的 了 吗 是 和 有 哪 谁 在 请 帮 我 这 些 说 讲 都 中 下 过 还 新 样
   a an the about what who which why when where how is are was were do did has have been made recently in of to for and on this our please answer english chinese project meeting meetings discussed discussion history summary summarize progress change changes changed`.split(
    /\s+/,
  ),
);
const timeline =
  /历史|综述|总结|变化|进展|\b(history|summary|summarize|progress|changes?|changed)\b/i;

type Candidate = Segment & {
  meetingId: string;
  title: string;
  date: string;
  score: number;
};

export function searchTranscript(
  question: string,
  meetings: Meeting[],
  records: RecordItem[],
  full: boolean,
  history: AskTurn[],
) {
  // A meeting may have been moved, deleted or edited since the previous turn.
  const sources = new Map<string, string>();
  if (!full || history.length)
    for (const m of meetings)
      for (const s of m.segments) sources.set(s.id, s.text);
  const valid = history.filter(
    ({ answer }) =>
      answer?.evidence.length &&
      answer.evidence.every(
        (e) => e.segmentId && sources.get(e.segmentId)?.includes(e.quote),
      ),
  );
  const context = valid.map(({ question, answer }) => ({
    question: question.slice(0, 240),
    answer: answer!.text.replace(/\[[\da-f-]{36}\]/gi, "").slice(0, 480),
  }));
  const followUp =
    context.length > 0 &&
    /^(那|还|再|它|他|她|这|谁|怎么|什么时候|为什么|具体|继续|负责人|截止|时间|原因|后来|详细|展开|还有|下一步|请补充|what|when|who|why|how|and|then|explain|elaborate)|上面|刚才|前面|呢[？?]?$|\b(it|them|they|that|those|this)\b/i.test(
      question,
    );
  const query = question.normalize("NFKC").toLowerCase();
  const words = new Set<string>();
  let previous = "";
  for (const { segment, isWordLike } of segmenter.segment(query)) {
    if (!isWordLike || filler.has(segment)) {
      previous = "";
      continue;
    }
    // ICU can split a name or domain term into 王/工 or 热/管理.
    const han = /^\p{Script=Han}+$/u.test(segment);
    if (han && previous) words.add(previous + segment);
    if (!han || segment.length > 1 || query.trim() === segment)
      words.add(segment);
    previous = han ? segment : "";
    if (words.size >= 64) break;
  }
  const overview =
    !words.size &&
    (timeline.test(query) ||
      /会议|项目|讨论|说了|讲了|怎么样|(?:哪些|什么)问题|\b(meetings?|project|discussed|discussion)\b/i.test(
        query,
      ));
  const normalize = (text: string) => text.normalize("NFKC").toLowerCase();
  const topic = new Set<string>();
  if (followUp)
    for (const turn of context.slice(-2)) {
      for (const { segment, isWordLike } of segmenter.segment(
        normalize(turn.question),
      )) {
        if (
          isWordLike &&
          segment.length > 1 &&
          !filler.has(segment) &&
          !words.has(segment)
        )
          topic.add(segment);
        if (topic.size >= 12) break;
      }
    }
  const weights = new Map<string, number>();
  if (!full && (words.size || topic.size)) {
    const speech = meetings.flatMap((m) =>
      m.segments.map((s) => normalize(s.text)),
    );
    for (const word of [...words, ...topic]) {
      const frequency = speech.reduce(
        (n, text) => n + Number(text.includes(word)),
        0,
      );
      weights.set(
        word,
        Math.log(1 + speech.length / (1 + frequency)) *
          (topic.has(word) ? 0.5 : 1),
      );
    }
  }
  const score = (text: string) => {
    const normalized = normalize(text);
    let hits = 0;
    for (const [word, weight] of weights)
      if (normalized.includes(word)) hits += weight;
    return hits;
  };
  // Use derived text only to locate the original speech. A stale quote or a
  // slide alone must never put an unrelated transcript into the answer.
  const hints = new Map<string, number>();
  if (!full && followUp) {
    const recent = valid.at(-1)!;
    const cited = new Set(recent.answer!.evidence.map((e) => e.segmentId));
    for (const m of meetings)
      for (const [i, s] of m.segments.entries()) {
        if (cited.has(s.id)) hints.set(s.id, 8);
        else if (
          cited.has(m.segments[i - 1]?.id) ||
          cited.has(m.segments[i + 1]?.id)
        )
          hints.set(s.id, 4);
      }
  }
  const kindLabel = {
    todo: "待办 负责人 任务 tasks action items owners",
    decision: "决定 决策 decisions",
  };
  const link = (text: string, evidence: Evidence[]) => {
    const weight = overview ? 1 : score(text);
    if (!weight) return;
    for (const e of evidence)
      if (e.segmentId && sources.get(e.segmentId)?.includes(e.quote))
        hints.set(e.segmentId, Math.max(weight, hints.get(e.segmentId) ?? 0));
  };
  if (!full) {
    for (const r of records) {
      link(`${kindLabel[r.kind]} ${r.text}`, r.evidence);
      for (const event of r.history)
        link(`${kindLabel[r.kind]} ${event.text}`, event.evidence);
    }
    for (const m of meetings) {
      const analysis = m.analyses.at(-1);
      if (!analysis || analysisIsStale(m, analysis)) continue;
      for (const claim of analysis.claims) {
        const label =
          claim.kind === "todo" || claim.kind === "decision"
            ? kindLabel[claim.kind]
            : "";
        link(`${label} ${claim.text}`, claim.evidence);
      }
      const minutes = analysis.minutes?.at(-1);
      if (!minutes) continue;
      for (const { point, headings } of minutesPoints(minutes.content))
        link(
          [...headings, point.text].join(" "),
          point.sourceIndices.flatMap(
            (i) => analysis.claims[i]?.evidence ?? [],
          ),
        );
      for (const resolution of minutes.resolutions ?? [])
        link(resolution.text, resolution.evidence);
    }
  }
  const matches: Candidate[] = [];
  for (const m of meetings)
    for (const s of m.segments) {
      const weight = full ? 1 : score(s.text) + (hints.get(s.id) ?? 0);
      if (weight || overview)
        matches.push({
          ...s,
          meetingId: m.id,
          title: m.title,
          date: m.occurredAt ?? m.created,
          score: weight,
        });
    }
  matches.sort((a, b) => a.date.localeCompare(b.date) || a.start - b.start);
  return { matches, context };
}

// Keep the strongest matches, reserving room for earlier and later decisions.
// Sampling equally ranked matches across time also covers unanalysed meetings.
export function selectCandidates(question: string, matches: Candidate[]) {
  const historical = timeline.test(question);
  const limit = historical ? 64 : 32;
  if (matches.length <= limit) return matches;
  const selected = new Set<Candidate>();
  function sample(items: Candidate[], count: number) {
    if (items.length <= count) for (const item of items) selected.add(item);
    else
      for (let i = 0; i < count; i++)
        selected.add(
          items[
            count === 1
              ? items.length - 1
              : Math.round((i * (items.length - 1)) / (count - 1))
          ],
        );
  }
  const ranked = [...matches].sort((a, b) => b.score - a.score);
  if (historical) {
    const best = new Map<string, Candidate>();
    for (const item of ranked)
      if (!best.has(item.meetingId)) best.set(item.meetingId, item);
    sample(
      [...best.values()].sort((a, b) => a.date.localeCompare(b.date)),
      limit / 2,
    );
    sample(matches, limit / 4);
  }
  const remaining = ranked.filter((s) => !selected.has(s));
  const threshold = remaining[limit - selected.size - 1].score;
  for (const s of remaining) if (s.score > threshold) selected.add(s);
  sample(
    remaining.filter((s) => s.score === threshold),
    limit - selected.size,
  );
  return matches.filter((s) => selected.has(s));
}
