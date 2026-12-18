import type { Claim, Segment, VisualFrame } from "../shared/types";
import { frameEvidenceText } from "../shared/visual";

const segmenter = new Intl.Segmenter("zh", { granularity: "word" });
const terms = (text: string) =>
  new Set(
    Array.from(segmenter.segment(text.normalize("NFKC").toLowerCase()))
      .filter((part) => part.isWordLike && part.segment.length > 1)
      .map((part) => part.segment),
  );

interface MeetingTopic {
  segmentId: string;
  quote: string;
  reviewedTopic?: string;
}

/** Index the immutable speech baseline once. Retrieval suggests material to
 * compare with the image; term overlap alone never admits a visual fact. */
export function indexMeetingTopics(segments: Segment[], speechClaims: Claim[]) {
  const speech = new Map(
    segments
      .filter((s) => s.speaker !== "non-speech" && s.text.trim())
      .map((s) => [s.id, s]),
  );
  const entries = new Map<string, MeetingTopic>();
  function add(segmentId: string, text: string, reviewedTopic?: string) {
    // Small exact excerpts keep one long ASR segment from consuming the budget.
    for (const match of text.matchAll(/[\s\S]{1,140}/gu)) {
      const quote = match[0].trim();
      if (!quote) continue;
      const key = JSON.stringify([segmentId, quote]);
      if (!entries.has(key))
        entries.set(key, { segmentId, quote, reviewedTopic });
    }
  }
  for (const c of speechClaims)
    for (const e of c.evidence)
      if (e.segmentId && speech.get(e.segmentId)?.text.includes(e.quote))
        add(e.segmentId, e.quote, Array.from(c.text).slice(0, 100).join(""));
  // Speech may establish an agenda even if no standalone claim was extracted.
  for (const s of speech.values()) add(s.id, s.text);

  const frequency = new Map<string, number>();
  const index = [...entries.values()].map((entry) => {
    const words = terms([entry.reviewedTopic, entry.quote].join(" "));
    for (const word of words)
      frequency.set(word, (frequency.get(word) ?? 0) + 1);
    return {
      entry,
      words,
      bytes: Buffer.byteLength(JSON.stringify(entry)) + 1,
    };
  });
  // Reserve part of each request for the breadth of the agenda. A translated
  // slide or a figure with little text can lack shared retrieval terms.
  const distinct = new Set<string>();
  const reviewed = index.filter((item) => item.entry.reviewedTopic);
  const timeline = (reviewed.length ? reviewed : index)
    .filter(({ entry }) => {
      const topic = entry.reviewedTopic ?? entry.segmentId;
      if (distinct.has(topic)) return false;
      distinct.add(topic);
      return true;
    })
    .sort(
      (a, b) =>
        speech.get(a.entry.segmentId)!.start -
        speech.get(b.entry.segmentId)!.start,
    );
  const overview = [
    timeline[0],
    timeline.at(-1),
    timeline[Math.floor(timeline.length / 2)],
  ].filter((item) => !!item);
  return (frames: VisualFrame[], byteBudget: number) => {
    const search = terms(
      frames.map((f) => f.title + "\n" + frameEvidenceText(f)).join("\n"),
    );
    const ranked = index
      .map((item) => {
        let score = 0;
        for (const word of item.words)
          if (search.has(word))
            score += Math.log(1 + index.length / frequency.get(word)!);
        return { item, score };
      })
      .sort(
        (a, b) =>
          b.score - a.score ||
          Number(!!b.item.entry.reviewedTopic) -
            Number(!!a.item.entry.reviewedTopic),
      );
    const selected = new Set<MeetingTopic>();
    let size = 2;
    function include({ entry, bytes }: (typeof index)[number], budget: number) {
      if (selected.has(entry) || size + bytes > budget) return;
      selected.add(entry);
      size += bytes;
    }
    for (const item of overview) include(item, byteBudget * 0.45);
    for (const { item } of ranked) include(item, byteBudget);
    return [...selected];
  };
}
