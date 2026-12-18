import type { Segment } from "../shared/types";

export interface SpeechEvidenceSource {
  id: string;
  quote: string;
}

export interface SpeechQuoteBinding {
  claimIndex: number;
  evidenceIndex: number;
  segmentId: string;
  sourceId: string;
  quote: string;
}

/** Keep exact transcript text, including whitespace, in segment-local sources. */
export function speechEvidenceSources(
  segment: Pick<Segment, "text">,
): SpeechEvidenceSource[] {
  const sources: SpeechEvidenceSource[] = [];
  for (let start = 0; start < segment.text.length;) {
    let end = Math.min(start + 1200, segment.text.length);
    if (end < segment.text.length) {
      const window = segment.text.slice(start, end);
      const boundary = [
        ...window.matchAll(/\r\n|[\r\n。！？；，]|[.!?;,]\s|\s+/g),
      ]
        .map((match) => match.index + match[0].length)
        .filter((offset) => offset >= 600)
        .at(-1);
      if (boundary !== undefined) end = start + boundary;
      if (
        /[\uD800-\uDBFF]/.test(segment.text[end - 1]) &&
        /[\uDC00-\uDFFF]/.test(segment.text[end])
      )
        end--;
      if (segment.text[end - 1] === "\r" && segment.text[end] === "\n") end--;
    }
    sources.push({
      id: `speech:${sources.length}`,
      quote: segment.text.slice(start, end),
    });
    start = end;
  }
  return sources;
}
