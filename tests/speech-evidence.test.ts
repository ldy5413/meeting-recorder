import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { speechEvidenceSources } from "../electron/speech-evidence";
import {
  bindVisualEvidence,
  visualEvidenceSources,
} from "../electron/visual-evidence";
import { checkEvidence } from "../electron/store";
import type { Claim, Segment, VisualFrame } from "../shared/types";

const makeSegment = (text: string): Segment => ({
  id: randomUUID(),
  start: 0,
  end: 5,
  speaker: "speaker-1",
  text,
});

const makeClaim = <T>(evidence: T[]) => ({
  kind: "summary",
  text: "Synthetic supported observation",
  owner: null,
  due: null,
  targetId: null,
  change: "new",
  evidence,
});

test("speech sources preserve contiguous original text, reasonable boundaries and Unicode without changing the transcript", () => {
  const sentence = "字".repeat(650) + "。";
  const texts = [
    "  Original  spacing, punctuation; and `X_H`.\r\n下一行 😀  ",
    sentence + "字".repeat(1400),
    "x".repeat(1199) + "😀" + "y".repeat(1500),
    "x".repeat(1199) + "\r\n" + "y".repeat(1500),
    "Long passage😀".repeat(1800),
    " ",
    "",
  ];
  for (const text of texts) {
    const segment = makeSegment(text);
    const baseline = JSON.stringify(segment);
    const sources = speechEvidenceSources(segment);
    assert.deepEqual(speechEvidenceSources(segment), sources);
    assert.equal(sources.map((source) => source.quote).join(""), text);
    assert.equal(
      new Set(sources.map((source) => source.id)).size,
      sources.length,
    );
    for (const source of sources) {
      assert.ok(source.quote.length > 0 && source.quote.length <= 1200);
      assert.ok(text.includes(source.quote));
      assert.ok(!/[\uD800-\uDBFF]$/.test(source.quote));
      assert.ok(!/^[\uDC00-\uDFFF]/.test(source.quote));
      assert.ok(!source.quote.endsWith("\r"));
      assert.ok(!source.quote.startsWith("\n"));
    }
    assert.equal(JSON.stringify(segment), baseline);
  }
  assert.equal(speechEvidenceSources(makeSegment(texts[1]))[0].quote, sentence);
});

test("speech source references bind to their own segment and audit exact text, including long transcripts", () => {
  const segments = [
    makeSegment("  模型不能替换单位：80 kPa，不代表已经完成。\n保留空格。"),
    makeSegment("😀".repeat(1500)),
  ];
  const sources = segments.map(speechEvidenceSources);
  const input = {
    claims: [
      makeClaim([
        { segmentId: segments[0].id, sourceId: sources[0][0].id },
        { segmentId: segments[1].id, sourceId: sources[1][1].id },
      ]),
    ],
  };
  const baseline = JSON.stringify({ input, segments });
  const result = bindVisualEvidence(input, [], segments);
  assert.deepEqual(result.claims[0].evidence, [
    { segmentId: segments[0].id, quote: sources[0][0].quote },
    { segmentId: segments[1].id, quote: sources[1][1].quote },
  ]);
  assert.deepEqual(
    result.speechQuoteBindings,
    result.claims[0].evidence.map((entry, evidenceIndex) => ({
      claimIndex: 0,
      evidenceIndex,
      segmentId: entry.segmentId,
      sourceId: input.claims[0].evidence[evidenceIndex].sourceId,
      quote: entry.quote,
    })),
  );
  assert.deepEqual(result.quoteBindings, []);
  checkEvidence(result.claims[0].evidence, segments);
  assert.equal(JSON.stringify({ input, segments }), baseline);
});

test("speech binding rejects foreign segments, nonexistent or mixed source IDs and model-written quotes", () => {
  const segment = makeSegment("Actual exact source.");
  const sourceId = speechEvidenceSources(segment)[0].id;
  for (const evidence of [
    { segmentId: segment.id, sourceId: "speech:999" },
    { segmentId: randomUUID(), sourceId },
    { segmentId: segment.id, sourceId: "text:0" },
    { segmentId: segment.id, sourceId: "parameter:0:0" },
    { segmentId: segment.id, sourceId, quote: segment.text },
    { segmentId: segment.id, sourceId, quote: "Changed facts." },
    { segmentId: segment.id, frameId: randomUUID(), sourceId },
    { frameId: segment.id, sourceId },
    { sourceId },
    { segmentId: segment.id, sourceId: "" },
  ])
    assert.throws(() =>
      bindVisualEvidence({ claims: [makeClaim([evidence])] }, [], [segment]),
    );
  assert.throws(
    () =>
      bindVisualEvidence(
        { claims: [makeClaim([{ segmentId: segment.id, sourceId }])] },
        [],
      ),
    /此片段不在当前输入/,
  );
  assert.throws(
    () =>
      bindVisualEvidence(
        {
          claims: [
            makeClaim([{ segmentId: segment.id, sourceId: "speech:999" }]),
          ],
        },
        [],
        [segment],
      ),
    /语音证据编号不存在.*合法编号：speech:0/,
  );
});

test("historical literal speech quotes remain unchanged and strict validation still rejects mismatches", () => {
  const segment = makeSegment("80 kPa，不代表已经完成。");
  const exact = makeClaim([
    { segmentId: segment.id, quote: "不代表已经完成。" },
  ]) as Claim;
  const result = bindVisualEvidence({ claims: [exact] }, [], [segment]);
  assert.deepEqual(result, {
    claims: [exact],
    quoteBindings: [],
    speechQuoteBindings: [],
  });
  checkEvidence(result.claims[0].evidence, [segment]);
  const incorrect = bindVisualEvidence(
    {
      claims: [makeClaim([{ segmentId: segment.id, quote: "代表已经完成。" }])],
    },
    [],
    [segment],
  );
  assert.equal(incorrect.claims[0].evidence[0].quote, "代表已经完成。");
  // A literal substring may be semantically unsupported; binding must not
  // rewrite the claim or replace the independent semantic review.
  assert.equal(incorrect.claims[0].text, "Synthetic supported observation");
  const mismatch = bindVisualEvidence(
    {
      claims: [makeClaim([{ segmentId: segment.id, quote: "80 MPa。" }])],
    },
    [],
    [segment],
  );
  assert.throws(
    () => checkEvidence(mismatch.claims[0].evidence, [segment]),
    /引文与原文不一致/,
  );
});

test("mixed speech and visual source binding keeps separate audits, parameter refs and original quotes", () => {
  const segment = makeSegment("画面展示的是测试建议，并未确认执行。");
  const frame: VisualFrame = {
    id: randomUUID(),
    file: `${randomUUID()}.jpg`,
    start: 0,
    end: 5,
    title: "Synthetic frame",
    text: "**温度**：60°C。",
    uncertain: "",
    excluded: false,
    parameters: [
      {
        object: "测试样品",
        metric: "温度",
        value: "60",
        unit: "°C",
        conditions: ["建议测试条件"],
      },
    ],
  };
  const parameterSource = visualEvidenceSources(frame).find(
    (source) => source.parameterIndex === 0,
  )!;
  const evidence = [
    { segmentId: segment.id, sourceId: speechEvidenceSources(segment)[0].id },
    { frameId: frame.id, sourceId: parameterSource.id },
    { frameId: frame.id, quote: frame.text },
  ];
  const result = bindVisualEvidence(
    { claims: [makeClaim(evidence)] },
    [frame],
    [segment],
  );
  assert.deepEqual(result.claims[0].evidence, [
    { segmentId: segment.id, quote: segment.text },
    { frameId: frame.id, quote: parameterSource.quote },
    { frameId: frame.id, quote: frame.text },
  ]);
  assert.deepEqual(result.claims[0].parameterRefs, [
    { frameId: frame.id, index: 0 },
  ]);
  assert.equal(result.speechQuoteBindings.length, 1);
  assert.equal(result.speechQuoteBindings[0].evidenceIndex, 0);
  assert.equal(result.quoteBindings.length, 1);
  assert.equal(result.quoteBindings[0].evidenceIndex, 1);
  checkEvidence(result.claims[0].evidence, [segment], [frame]);
  assert.throws(() =>
    bindVisualEvidence(
      {
        claims: [
          makeClaim([{ frameId: frame.id, sourceId: evidence[0].sourceId }]),
        ],
      },
      [frame],
      [segment],
    ),
  );
});
