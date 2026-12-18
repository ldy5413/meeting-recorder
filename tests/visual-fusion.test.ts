import { languageFixture } from "./language-fixture";
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, validateClaims } from "../electron/store";
import { Services } from "../electron/services";
import { indexMeetingTopics } from "../electron/meeting-topics";
import {
  withParameterDetails,
  parameterText,
  relatedClaims,
} from "../shared/visual";
import { markdown } from "../electron/export";
import {
  ClaimSchema,
  type Claim,
  type Job,
  type Meeting,
  type VisualFrame,
} from "../shared/types";

test("meeting topic retrieval fits UTF-8 budgets and preserves distant and unextracted speech", () => {
  const segments = Array.from({ length: 24 }, (_, i) => ({
    id: randomUUID(),
    start: i * 65,
    end: i * 65 + 3,
    speaker: "unknown",
    text: `评审第${i + 1}组独立的数据。${i === 14 ? "演示资料代号 Hyacinth。" : ""}`,
  }));
  const claims = segments.map((s, i) =>
    ClaimSchema.parse({
      kind: "summary",
      text: `第${i + 1}组的评审`,
      owner: null,
      due: null,
      change: "new",
      targetId: null,
      evidence: [{ segmentId: s.id, quote: s.text }],
    }),
  );
  const frame: VisualFrame = {
    id: randomUUID(),
    file: `${randomUUID()}.jpg`,
    start: 1800,
    end: 1805,
    title: "",
    text: "Unrelated vocabulary",
    uncertain: "",
    excluded: false,
  };
  const select = indexMeetingTopics(segments, claims);
  const budget = 1200;
  const topics = select([frame], budget);
  assert.ok(Buffer.byteLength(JSON.stringify(topics)) <= budget);
  assert.ok(topics.length < segments.length);
  assert.ok(
    topics.some(
      (t) =>
        t.segmentId === segments.at(-1)!.id &&
        t.reviewedTopic === claims.at(-1)!.text,
    ),
  );
  const raw = indexMeetingTopics(segments, [])(
    [{ ...frame, text: "Hyacinth" }],
    budget,
  );
  assert.ok(
    raw.some(
      (t) => t.segmentId === segments[14].id && t.quote === segments[14].text,
    ),
  );
  assert.ok(raw.every((t) => !t.reviewedTopic));
});

test("table facts remain available for novelty comparison despite repeated evidence; complete 13-parameter rows keep every reference", () => {
  const frame: VisualFrame = {
    id: randomUUID(),
    file: `${randomUUID()}.jpg`,
    start: 0,
    end: 10,
    title: "Test table",
    text: "Cell specifications",
    uncertain: "",
    excluded: false,
    parameters: Array.from({ length: 13 }, (_, i) => ({
      object: "Sample",
      metric: `Metric ${i}`,
      value: String(i),
      unit: "V",
      conditions: ["at 25 C", "to 80% capacity"],
    })),
  };
  const table = ClaimSchema.parse(
    withParameterDetails(
      {
        kind: "summary",
        text: "Cell specifications",
        owner: null,
        due: null,
        targetId: null,
        change: "new",
        evidence: [{ frameId: frame.id, quote: frame.text }],
        parameterRefs: frame.parameters!.map((_, index) => ({
          frameId: frame.id,
          index,
        })),
      },
      [frame],
    ),
  );
  assert.equal(table.parameterRefs?.length, 13);
  assert.ok(table.text.includes(parameterText(frame.parameters![12])));
  assert.throws(
    () =>
      withParameterDetails(
        { ...table, parameterRefs: [{ frameId: frame.id, index: 13 }] },
        [frame],
      ),
    /索引 13 不存在.*合法索引为 0-12/,
  );
  const later: Claim = {
    ...table,
    text: "A different visual fact",
    parameterRefs: [],
  };
  const budget = JSON.stringify(table).length - 100;
  const related = relatedClaims([table, later], [], budget, [frame]);
  assert.equal(related[0].text, table.text);
  assert.ok(related[0].text.includes("to 80% capacity"));
  assert.ok(JSON.stringify(related).length <= budget + 10);
  assert.ok(!("evidence" in related[0]));
});

test("identical images reuse observations while explicit re-recognition bypasses cache and preserves historical parameter citations", async () => {
  const root = mkdtempSync(join(tmpdir(), "visual-cache-")),
    audio = join(root, "audio");
  mkdirSync(audio);
  mkdirSync(join(root, "frames"));
  const store = new Store(join(root, "library.sqlite"));
  const m = store.createMeeting("Cache", null);
  m.audio = `${m.id}.webm`;
  const frames: VisualFrame[] = [0, 5].map((start) => ({
    id: randomUUID(),
    file: `${randomUUID()}.jpg`,
    start,
    end: start + 5,
    title: "",
    text: "",
    uncertain: "",
    excluded: false,
  }));
  frames.forEach((f) =>
    writeFileSync(join(root, "frames", f.file), "identical image bytes"),
  );
  m.video = {
    duration: 10,
    width: 320,
    height: 180,
    hasAudio: false,
    revision: 0,
    extracted: true,
    frames,
  };
  store.put("meetings", m);
  let requests = 0;
  const service = new Services(
    store,
    audio,
    () => ({
      asrUrl: "http://localhost",
      baseUrl: "http://localhost",
      model: "test",
      contextBudget: 65536,
      consent: true,
      visualConsent: true,
    }),
    () => "",
  );
  service.chat = async () => {
    requests++;
    const value = {
      contentType: "content",
      title: "Parameter",
      text: "Observed parameter",
      uncertain: "",
      parameters: [
        {
          object: "Sample",
          metric: "Cycle Life",
          value: String(requests * 1000),
          unit: "cycles",
          conditions: ["to 80% capacity"],
        },
      ],
    };
    return { raw: JSON.stringify(value), value };
  };
  const wait = async () => {
    while (service.controllers.size) await new Promise((r) => setTimeout(r, 5));
  };
  try {
    const first = service.start(m.id, "visuals");
    await wait();
    assert.equal(store.get<Job>("jobs", first.id).status, "complete");
    assert.equal(requests, 1);
    const observed = store.get<Meeting>("meetings", m.id),
      oldFrame = structuredClone(observed.video!.frames[0]);
    const claim = withParameterDetails(
      {
        kind: "summary",
        text: "Observed life",
        owner: null,
        due: null,
        change: "new",
        targetId: null,
        evidence: [{ frameId: oldFrame.id, quote: oldFrame.text }],
        parameterRefs: [{ frameId: oldFrame.id, index: 0 }],
      },
      [oldFrame],
    );
    observed.analyses.push({
      id: randomUUID(),
      created: new Date().toISOString(),
      version: 0,
      raw: "{}",
      claims: [claim],
      editedNotes: null,
      visual: { revision: observed.video!.revision, frames: [oldFrame] },
    });
    observed.video!.frames[0].needsRecognition = true;
    observed.video!.revision++;
    store.put("meetings", observed);
    const second = service.start(m.id, "visuals");
    await wait();
    assert.equal(store.get<Job>("jobs", second.id).status, "complete");
    assert.equal(requests, 2);
    const current = store.get<Meeting>("meetings", m.id);
    assert.equal(current.video!.frames[0].parameters![0].value, "2000");
    assert.equal(current.video!.frames[1].parameters![0].value, "1000");
    assert.equal(
      store.resolveEvidence(claim.evidence.at(-1)!).frame?.parameters?.[0]
        .value,
      "1000",
    );
  } finally {
    store.close();
  }
});

test("parameter conditions survive summarization, export and historical snapshots; foreign references fail", () => {
  const frame: VisualFrame = {
    id: randomUUID(),
    file: `${randomUUID()}.jpg`,
    start: 0,
    end: 10,
    title: "Cell",
    text: "Gen4 Cycle Life >1000 cycles to 80% capacity",
    uncertain: "",
    excluded: false,
    parameters: [
      {
        object: "Gen4",
        metric: "Cycle Life",
        value: ">1000",
        unit: "cycles",
        conditions: ["to 80% capacity"],
      },
    ],
  };
  const proposed: Claim = {
    kind: "summary",
    text: "Gen4寿命超过1000次",
    owner: null,
    due: null,
    targetId: null,
    change: "new",
    evidence: [{ frameId: frame.id, quote: frame.text }],
    parameterRefs: [{ frameId: frame.id, index: 0 }],
  };
  const claim = withParameterDetails(proposed, [frame]);
  assert.match(claim.text, /to 80% capacity/);
  assert.deepEqual(withParameterDetails(claim, [frame]), claim);
  validateClaims([claim], [], [], {}, [frame]);
  assert.throws(() =>
    withParameterDetails(
      { ...proposed, parameterRefs: [{ frameId: frame.id, index: 1 }] },
      [frame],
    ),
  );
  assert.throws(() =>
    validateClaims(
      [{ ...claim, evidence: [{ frameId: randomUUID(), quote: frame.text }] }],
      [],
      [],
      {},
      [frame],
    ),
  );
  const root = mkdtempSync(join(tmpdir(), "parameter-snapshot-"));
  const store = new Store(join(root, "library.sqlite"));
  try {
    const m = store.createMeeting("Parameters", null);
    m.analyses.push({
      id: randomUUID(),
      created: new Date().toISOString(),
      version: 0,
      raw: "{}",
      editedNotes: null,
      claims: [claim],
      visual: { revision: 1, frames: [frame] },
    });
    store.put("meetings", m);
    const historical = store.get<Meeting>("meetings", m.id);
    assert.match(markdown(historical), /to 80% capacity/);
    assert.equal(
      parameterText(historical.analyses[0].visual!.frames[0].parameters![0]),
      parameterText(frame.parameters![0]),
    );
  } finally {
    store.close();
  }
});

test("mixed analysis preserves speech and relevant slide details while excluding unrelated desktop activity, including on retry", async () => {
  const root = mkdtempSync(join(tmpdir(), "visual-fusion-"));
  const audio = join(root, "audio");
  mkdirSync(audio);
  mkdirSync(join(root, "frames"));
  const store = new Store(join(root, "library.sqlite"));
  const m = store.createMeeting("Fusion", null);
  m.audio = `${m.id}.webm`;
  const segment = {
    id: randomUUID(),
    start: 0,
    end: 8,
    speaker: "speaker_0",
    text: "请看样品容量表，这个方案还待评估。",
  };
  const frames: VisualFrame[] = [0, 5, 120].map((start) => ({
    id: randomUUID(),
    file: `${randomUUID()}.jpg`,
    start,
    end: start + 5,
    title: "方案",
    text: "容量 80 Ah\n聊天窗口：「样品容量表」个人相册上传进度 73%，准备打印旅行照片。",
    uncertain: "",
    excluded: false,
    model: "test",
    contentType: "content",
    parameters: [
      {
        object: "Sample",
        metric: "Capacity",
        value: "80",
        unit: "Ah",
        conditions: [],
      },
    ],
  }));
  // A different parameter is shown late, after the capacity discussion.
  frames[2].text = "容量 91 Ah";
  frames[2].parameters![0].value = "91";
  frames.forEach((f) => writeFileSync(join(root, "frames", f.file), "image"));
  m.video = {
    width: 100,
    height: 100,
    duration: 125,
    hasAudio: true,
    revision: 1,
    extracted: true,
    frames,
  };
  m.segments = [segment];
  m.status = "ready";
  store.put("meetings", m);
  const service = new Services(
    store,
    audio,
    () => ({
      asrUrl: "http://localhost",
      baseUrl: "http://localhost",
      model: "test",
      contextBudget: 65536,
      consent: true,
      visualConsent: true,
    }),
    () => "",
  );
  let speechCalls = 0,
    visualCalls = 0,
    fail = true;
  let omitNovel = true,
    feedbackSeen = false;
  let omitRelevance = true,
    relevanceFeedbackSeen = false;
  let malformedReference = true,
    referenceFeedbackSeen = false;
  service.chat = async (prompt, value: any) => {
    const language = languageFixture(value);
    if (language) return language;
    let result: unknown;
    if (value.proposedClaims) {
      assert.ok(
        !value.proposedClaims.some((c: Claim) => c.text === "重复语音候选"),
      );
      if (value.validationError?.includes("novel")) feedbackSeen = true;
      if (value.validationError?.includes("meetingRelated"))
        relevanceFeedbackSeen = true;
      if (value.frames) {
        assert.match(prompt, /"meetingRelated":true/);
        if (value.frames[0].id !== frames[2].id) {
          assert.ok(
            value.proposedClaims.some(
              (c: Claim) => c.text === "准备打印旅行照片。",
            ),
          );
          assert.ok(
            value.proposedClaims.some(
              (c: Claim) => c.text === "「样品容量表」个人相册上传进度 73%",
            ),
          );
        }
        assert.ok(
          value.existingClaims.some((c: Claim) => c.text === "方案仍待评估"),
        );
      }
      if (value.frames && fail) {
        fail = false;
        throw new Error("temporary image review failure");
      }
      result = {
        reviews: value.proposedClaims.map((claim: Claim, index: number) => ({
          index,
          supported: true,
          meetingRelated: claim.text !== "「样品容量表」个人相册上传进度 73%",
          topicSegmentId:
            claim.text === "准备打印旅行照片。" ? randomUUID() : segment.id,
          novel: !value.existingClaims?.some(
            (c: Claim) => c.text === claim.text,
          ),
          reason: "fixture",
        })),
      };
      if (value.frames && omitNovel) {
        omitNovel = false;
        (result as any).reviews.forEach((r: any) => delete r.novel);
      }
      if (value.frames?.[0].id === frames[1].id && omitRelevance) {
        omitRelevance = false;
        (result as any).reviews.forEach((r: any) => delete r.meetingRelated);
      }
    } else if (value.sections) result = { supported: true };
    else if (value.claims)
      result = {
        sections: [
          {
            title: "展示内容",
            claimIndices: value.allowedIndices,
            children: [],
          },
        ],
      };
    else {
      if (value.frames) {
        visualCalls++;
        assert.match(prompt, /全场议题/);
        assert.ok(
          value.meetingTopics.some(
            (t: { segmentId: string; quote: string; reviewedTopic?: string }) =>
              t.segmentId === segment.id &&
              t.quote === segment.text &&
              t.reviewedTopic === "方案仍待评估",
          ),
        );
        assert.equal(value.existingClaims, undefined);
        if (value.validationError?.includes("参数引用"))
          referenceFeedbackSeen = true;
      } else {
        assert.doesNotMatch(prompt, /图表计数须逐一核对/);
        speechCalls++;
      }
      const distant = value.frames?.[0].id === frames[2].id;
      const capacity = distant ? "91" : "80";
      if (distant) assert.deepEqual(value.segments, []);
      result = {
        claims: [
          {
            kind: "summary",
            text: value.frames ? `画面容量为${capacity} Ah` : "方案仍待评估",
            owner: null,
            due: null,
            targetId: null,
            change: "new",
            ...(value.frames
              ? { parameterRefs: [{ frameId: value.frames[0].id, index: 0 }] }
              : {}),
            evidence: value.frames
              ? [{ frameId: value.frames[0].id, quote: `容量 ${capacity} Ah` }]
              : [{ segmentId: segment.id, quote: segment.text }],
          },
        ],
      };
      if (value.frames && malformedReference) {
        malformedReference = false;
        (result as any).claims[0].evidence = [
          { segmentId: segment.id, quote: segment.text },
        ];
      }
      if (value.frames && !distant)
        for (const [text, evidence] of [
          ["重复语音候选", [{ segmentId: segment.id, quote: segment.text }]],
          [
            "准备打印旅行照片。",
            [{ frameId: value.frames[0].id, quote: "准备打印旅行照片。" }],
          ],
          [
            "「样品容量表」个人相册上传进度 73%",
            [
              {
                frameId: value.frames[0].id,
                quote: "「样品容量表」个人相册上传进度 73%",
              },
              { segmentId: segment.id, sourceId: "speech:0" },
            ],
          ],
        ])
          (result as any).claims.push({
            kind: "summary",
            text,
            owner: null,
            due: null,
            targetId: null,
            change: "new",
            evidence,
          });
    }
    return { value: result, raw: JSON.stringify(result) };
  };
  const wait = async () => {
    while (service.controllers.size) await new Promise((r) => setTimeout(r, 5));
  };
  try {
    const job = service.start(m.id, "analyze", true);
    await wait();
    const failed = store.get<Job>("jobs", job.id);
    assert.equal(failed.status, "failed", failed.error ?? "");
    assert.equal(failed.checkpoint?.length, 1);
    // Simulate an interrupted older build that had already approved the desktop frame.
    failed.analysisPipeline = 5;
    failed.checkpoint!.push(
      JSON.stringify({
        claims: [
          {
            ...JSON.parse(failed.checkpoint![0]).claims[0],
            text: "旧画面条目",
          },
        ],
        verificationRaw: "{}",
      }),
    );
    store.put("jobs", failed);
    service.retry(job.id);
    await wait();
    assert.equal(store.get<Job>("jobs", job.id).status, "complete");
    assert.equal(speechCalls, 1);
    assert.equal(feedbackSeen, true);
    assert.equal(relevanceFeedbackSeen, true);
    assert.equal(visualCalls, 5);
    assert.equal(referenceFeedbackSeen, true);
    assert.ok(
      store
        .get<Job>("jobs", job.id)
        .checkpoint!.slice(1, 3)
        .every(
          (raw) =>
            JSON.parse(raw).discardedSpeechOnly === 1 &&
            JSON.parse(raw).discardedUnlinkedVisual === 2,
        ),
    );
    assert.deepEqual(
      store
        .get<Meeting>("meetings", m.id)
        .analyses[0].claims.map((c) => c.text.split("\n")[0]),
      ["方案仍待评估", "画面容量为80 Ah", "画面容量为91 Ah"],
    );
    assert.ok(
      store
        .get<Meeting>("meetings", m.id)
        .analyses[0].claims[2].evidence.every((e) => !!e.frameId),
    );
  } finally {
    store.close();
  }
});
