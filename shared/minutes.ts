import type {
  Analysis,
  Meeting,
  MeetingMinutes,
  MinutesContent,
  MinutesPoint,
  MinutesSection,
} from "./types";
import { MinutesContentSchema } from "./types";
import { translate } from "./messages";

export const resolutionLabels = {
  pending: "待确认",
  corrected: "本版纪要已复核",
  disagreement: "保留不同意见",
} as const;

export function minutesPoints(
  content: MinutesContent,
): { point: MinutesPoint; headings: string[]; itemIndex: number }[] {
  const walk = (
    sections: MinutesSection[],
    parents: string[],
  ): ReturnType<typeof minutesPoints> =>
    sections.flatMap((s) => [
      ...s.items.map((point, itemIndex) => ({
        point,
        headings: [...parents, s.title],
        itemIndex,
      })),
      ...walk(s.children, [...parents, s.title]),
    ]);
  return [
    ...content.overview.map((point, itemIndex) => ({
      point,
      headings: [],
      itemIndex,
    })),
    ...walk(content.sections, []),
  ];
}

export function validateMinutes(
  value: unknown,
  claimCount: number,
): MinutesContent {
  const content = MinutesContentSchema.parse(value);
  const walk = (sections: MinutesSection[], depth: number) => {
    if (depth > 3 && sections.length) throw new Error("纪要章节层级过深");
    for (const section of sections) {
      if (!section.items.length && !section.children.length)
        throw new Error("纪要不能包含空章节");
      walk(section.children, depth + 1);
    }
  };
  walk(content.sections, 1);
  const points = minutesPoints(content);
  if (claimCount && (!content.overview.length || !content.sections.length))
    throw new Error("纪要须包含全场总览和模板章节");
  if (!claimCount && points.length)
    throw new Error("没有详细条目，不能生成事实纪要");
  if (
    points.length > 80 ||
    points.reduce((n, p) => n + p.point.text.length, 0) > 12000
  )
    throw new Error("纪要过长，请归并议题并提炼关键结果");
  for (const { point } of points) {
    if (
      new Set(point.sourceIndices).size !== point.sourceIndices.length ||
      point.sourceIndices.some((i) => i >= claimCount)
    )
      throw new Error(
        `纪要依据编号无效：合法范围 0 到 ${claimCount - 1}，每条依据不得重复`,
      );
  }
  return content;
}

export function analysisIsStale(
  meeting: { version: number; video?: { revision: number } },
  analysis: Pick<Analysis, "version" | "visual">,
) {
  return (
    analysis.version !== meeting.version ||
    !!(analysis.visual && analysis.visual.revision !== meeting.video?.revision)
  );
}
export function currentMinutes(meeting: Meeting): MeetingMinutes | undefined {
  const analysis = meeting.analyses.at(-1);
  return analysis && !analysisIsStale(meeting, analysis)
    ? analysis.minutes?.at(-1)
    : undefined;
}

export function minutesMarkdown(minutes: MeetingMinutes, links = false) {
  const point = (p: MinutesPoint) =>
    `- ${p.text}${links ? ` ${p.sourceIndices.map((i) => `[${i + 1}](#claim-${i})`).join(" ")}` : ""}`;
  const section = (s: MinutesSection, level: number): string =>
    `${"#".repeat(level)} ${s.title}\n\n${s.items.map(point).join("\n")}\n\n${s.children.map((c) => section(c, level + 1)).join("\n")}`;
  const locale = minutes.language.locale.startsWith("zh") ? "zh-CN" : "en";
  const pending = minutes.resolutions?.filter(
    (r) => r.status === "pending",
  ).length;
  const notice = pending
    ? `**${translate(locale, "已完成，有 {p0} 项待确认", { p0: pending })}**\n\n`
    : "";
  const reviews =
    minutes.resolutions
      ?.map((r) => {
        const label = translate(locale, resolutionLabels[r.status]);
        const source = links
          ? ` · [${translate(locale, "原始详细分析")} ${r.sourceIndex + 1}](#claim-${r.sourceIndex})`
          : "";
        const quotes = r.evidence
          .map(
            (e) =>
              `\n> ${e.quote.replace(/\n/g, "\n> ")}${links ? ` [↗](#s-${e.segmentId})` : ""}`,
          )
          .join("");
        return `\n\n**${label}${source}** ${r.text}${quotes}`;
      })
      .join("") ?? "";
  return `${notice}${minutes.content.overview.map(point).join("\n\n")}\n\n${minutes.content.sections.map((s) => section(s, 3)).join("\n")}${reviews}`;
}
