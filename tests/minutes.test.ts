import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Store } from "../electron/store";
import { ModelOutputError, Services } from "../electron/services";
import { organizeMinutes } from "../electron/minutes";
import { relatedClaimsForMinutes } from "../electron/minutes-recovery";
import {
  validateMinutes,
  currentMinutes,
  minutesPoints,
} from "../shared/minutes";
import { reportLabels } from "../shared/language";
import { markdown, subtitle } from "../electron/export";
import { backup, stageRestore } from "../electron/backup";
import type { Analysis, Job, Meeting, Settings } from "../shared/types";
import { languageFixture } from "./language-fixture";
import { minutesFixture } from "./minutes-fixture";
import { contextOf } from "../shared/analysis";

const language = {
  requested: "zh-CN" as const,
  locale: "zh-CN",
  labels: reportLabels["zh-CN"],
};
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "meeting-minutes-"));
  mkdirSync(join(root, "audio"));
  const store = new Store(join(root, "library.sqlite"));
  const m = store.createMeeting("Synthetic workshop", null);
  store.saveTranscript(
    m.id,
    0,
    [
      {
        id: randomUUID(),
        start: 0,
        end: 3,
        speaker: "speaker-1",
        text: "我下周验证接口。",
      },
    ],
    {},
  );
  const meeting = store.get<Meeting>("meetings", m.id);
  const analysis: Analysis = {
    id: randomUUID(),
    version: meeting.version,
    created: new Date().toISOString(),
    raw: "[]",
    editedNotes: null,
    language,
    snapshot: store.snapshot(meeting),
    claims: [
      {
        kind: "todo",
        text: "验证接口",
        owner: null,
        due: null,
        targetId: null,
        change: "new",
        evidence: [
          { segmentId: meeting.segments[0].id, quote: "我下周验证接口。" },
        ],
      },
    ],
  };
  meeting.analyses.push(analysis);
  store.put("meetings", meeting);
  const config: Settings = {
    model: "fixture",
    baseUrl: "http://localhost",
    asrUrl: "http://localhost",
    consent: true,
    contextBudget: 32000,
  };
  const service = new Services(
    store,
    join(root, "audio"),
    () => config,
    () => "",
  );
  return { root, store, meeting, analysis, service, config };
}
const point = {
  text: "讨论了接口验证，后续需要开展验证。",
  sourceIndices: [0],
};
const draft = () => ({
  overview: [point],
  sections: [{ title: "后续待办", items: [point], children: [] }],
});
async function idle(service: Services) {
  while (service.controllers.size) await new Promise((r) => setTimeout(r, 5));
}

test("synthesis validates references, decisions, action coverage and weekly person structure", () => {
  const { store, meeting, analysis } = fixture();
  try {
    assert.throws(
      () =>
        validateMinutes(
          { ...draft(), overview: [{ ...point, sourceIndices: [99] }] },
          1,
        ),
      /编号/,
    );
    assert.throws(
      () =>
        organizeMinutes(
          {
            ...draft(),
            sections: [{ title: "决策", items: [point], children: [] }],
          },
          analysis,
          meeting,
          "project-progress",
          language,
        ),
      /语音决策/,
    );
    const weekly = organizeMinutes(
      {
        overview: [point],
        entries: [{ ...point, person: "speaker-1", column: "plans" }],
      },
      analysis,
      meeting,
      "weekly",
      language,
    );
    assert.equal(weekly.sections[0].title, "speaker-1");
    assert.equal(weekly.sections[0].children[0].title, "下周计划");
    assert.throws(
      () =>
        organizeMinutes(
          {
            overview: [point],
            entries: [
              { ...point, person: "speaker-1 (Alice)", column: "plans" },
            ],
          },
          analysis,
          meeting,
          "weekly",
          language,
        ),
      /归属/,
    );
    analysis.claims.push({
      ...analysis.claims[0],
      kind: "summary",
      evidence: [
        { frameId: randomUUID(), quote: "Configuration file displayed" },
      ],
    });
    const visual = { text: "展示了配置文件", sourceIndices: [1] };
    assert.throws(
      () =>
        organizeMinutes(
          {
            overview: [point],
            sections: [{ title: "进展", items: [visual], children: [] }],
          },
          analysis,
          meeting,
          "project-progress",
          language,
        ),
      /遗漏/,
    );
    const result = organizeMinutes(
      {
        overview: [point],
        sections: [{ title: "进展", items: [visual, point], children: [] }],
      },
      analysis,
      meeting,
      "project-progress",
      language,
    );
    assert.match(result.sections[0].items[0].text, /^画面观察：/);
  } finally {
    store.close();
  }
});

test("only omitted children default to empty arrays, including nested sections", () => {
  const leaf = { title: "进展", items: [point] };
  const parse = (section: unknown) =>
    validateMinutes({ overview: [point], sections: [section] }, 1);
  const parent = { title: "议题", items: [], children: [leaf] };
  assert.deepEqual(parse(parent).sections[0].children[0].children, []);
  for (const children of [null, {}, ""]) {
    assert.throws(() => parse({ ...leaf, children }), /children/);
  }
  assert.throws(() => parse({ ...leaf, items: [] }), /空章节/);
});

test("an omitted children field needs no model correction", async (t) => {
  const { store, meeting, service } = fixture();
  t.after(() => store.close());
  let calls = 0;
  service.chat = async (_system, data: any) => {
    if (data.minutesTask !== "compose") return minutesFixture(data)!;
    calls++;
    const value = {
      overview: [point],
      sections: [
        { title: "后续待办", items: [{ ...point, sourceIndices: [0, 0] }] },
        { title: "未提及", items: [], children: [{ title: "空", items: [] }] },
      ],
    };
    return { value, raw: JSON.stringify(value) };
  };
  const job = service.start(meeting.id, "synthesize");
  await idle(service);
  assert.equal(store.get<Job>("jobs", job.id).status, "complete");
  assert.equal(calls, 1);
  assert.deepEqual(
    currentMinutes(store.get<Meeting>("meetings", meeting.id))!.content,
    draft(),
  );
});

test("composition repairs structure and then a misplaced topic before auditing the draft", async (t) => {
  const { store, meeting, analysis, service } = fixture();
  t.after(() => store.close());
  analysis.claims[0].kind = "topic";
  analysis.claims.push({
    ...analysis.claims[0],
    kind: "decision",
    text: "保留接口",
  });
  store.put("meetings", meeting);
  const stages: string[] = [];
  let compose = 0;
  service.chat = async (_system, data: any) => {
    stages.push(data.minutesTask);
    if (data.minutesTask !== "compose") return minutesFixture(data)!;
    compose++;
    const decision = { text: "保留接口", sourceIndices: [1] };
    const topic = { text: "讨论接口验证", sourceIndices: [0] };
    const value = {
      overview: [topic],
      sections: [
        {
          title: "决策",
          items: [],
          children:
            compose === 1
              ? null
              : [
                  {
                    title: "接口",
                    items: compose === 2 ? [decision, topic] : [decision],
                  },
                ],
        },
        ...(compose === 2 ? [] : [{ title: "进展", items: [topic] }]),
      ],
    };
    if (compose === 3) {
      assert.match(data.validationError, /决策.*接口.*第2条/);
      assert.match(data.validationError, /当前引用.*\[0\].*topic/);
      assert.match(data.validationError, /语音决策.*\[1\]/);
      assert.match(data.validationError, /不得.*无关/);
    }
    return { value, raw: JSON.stringify(value) };
  };
  const job = service.start(meeting.id, "synthesize");
  await idle(service);
  const saved = store.get<Job>("jobs", job.id);
  assert.equal(saved.status, "complete", saved.error ?? undefined);
  assert.deepEqual(stages, [
    "agenda",
    "compose",
    "compose",
    "compose",
    "support",
    "coverage",
  ]);
  const sections = currentMinutes(store.get<Meeting>("meetings", meeting.id))!
    .content.sections;
  assert.deepEqual(sections[0].children[0].items[0].sourceIndices, [1]);
  assert.deepEqual(sections[1].items[0].sourceIndices, [0]);
  assert.deepEqual(sections[1].children, []);
});

test("composition stops after repeated unsupported decisions without saving minutes", async (t) => {
  const { store, meeting, service } = fixture();
  t.after(() => store.close());
  let calls = 0;
  service.chat = async (_system, data: any) => {
    if (data.minutesTask !== "compose") return minutesFixture(data)!;
    calls++;
    const value = {
      overview: [point],
      sections: [{ title: "决策", items: [point] }],
    };
    return { value, raw: JSON.stringify(value) };
  };
  const job = service.start(meeting.id, "synthesize");
  await idle(service);
  const saved = store.get<Job>("jobs", job.id);
  assert.equal(saved.status, "failed");
  assert.match(saved.error!, /语音决策.*\[\].*省略决策章节/);
  assert.equal(calls, 3);
  assert.equal(saved.modelRepairs, 1);
  assert.equal(
    currentMinutes(store.get<Meeting>("meetings", meeting.id)),
    undefined,
  );
});

test("invalid JSON and invalid compose shape share a single format retry", async (t) => {
  const { store, meeting, service } = fixture();
  t.after(() => store.close());
  let calls = 0;
  service.chat = async (_system, data: any) => {
    if (data.minutesTask !== "compose") return minutesFixture(data)!;
    if (++calls === 1) throw new ModelOutputError("invalid JSON", "{");
    return { value: {}, raw: "{}" };
  };
  const job = service.start(meeting.id, "synthesize");
  await idle(service);
  assert.equal(store.get<Job>("jobs", job.id).status, "failed");
  assert.equal(calls, 3);
  assert.equal(store.get<Job>("jobs", job.id).modelRepairs, 1);
});

test("failed synthesis retains detailed results, retry reuses draft and creates independent versions", async () => {
  const { store, meeting, analysis, service } = fixture();
  const before = JSON.stringify(analysis);
  let compose = 0,
    fail = true;
  service.chat = async (_system, data: any) => {
    if (data.minutesTask === "agenda") return minutesFixture(data)!;
    let value: any;
    if (data.minutesTask === "compose") {
      compose++;
      value = draft();
    } else if (data.minutesTask === "support") {
      if (fail) throw new Error("temporary service failure");
      value = {
        reviews: data.proposed.map((p: any) => ({
          index: p.index,
          supported: true,
          reason: "direct evidence",
        })),
      };
    } else if (data.minutesTask === "coverage") value = { missing: [] };
    else
      throw new Error(
        "Unexpected call; synthesis must not transcribe or recognize images",
      );
    return { value, raw: JSON.stringify(value) };
  };
  try {
    const job = service.start(meeting.id, "synthesize", false, analysis.id);
    await idle(service);
    assert.equal(store.get<Job>("jobs", job.id).status, "failed");
    assert.equal(
      JSON.stringify(store.get<Meeting>("meetings", meeting.id).analyses[0]),
      before,
    );
    store.configure("meetings", meeting.id, {
      ...contextOf(meeting.context),
      additionalRequirements: "New focus",
      reportLanguage: "en",
    });
    fail = false;
    service.retry(job.id);
    await idle(service);
    assert.equal(store.get<Job>("jobs", job.id).status, "complete");
    assert.equal(compose, 1);
    const first = store.get<Meeting>("meetings", meeting.id).analyses[0]
      .minutes![0];
    assert.equal(first.additionalRequirements, "");
    assert.equal(first.language.locale, "zh-CN");
    service.start(meeting.id, "synthesize", false, analysis.id);
    await idle(service);
    const next = store.get<Meeting>("meetings", meeting.id);
    assert.equal(next.analyses.length, 1);
    assert.equal(next.analyses[0].minutes!.length, 2);
    assert.deepEqual(next.analyses[0].minutes![0], first);
    assert.equal(
      next.analyses[0].minutes![1].additionalRequirements,
      "New focus",
    );
    assert.equal(next.analyses[0].minutes![1].language.locale, "en");
    assert.equal(
      JSON.stringify({ ...next.analyses[0], minutes: undefined }),
      before,
    );
    assert.ok(currentMinutes(next));
    next.version++;
    store.put("meetings", next);
    assert.equal(currentMinutes(next), undefined);
    assert.throws(
      () => service.start(meeting.id, "synthesize", false, analysis.id),
      /过期/,
    );
  } finally {
    store.close();
  }
});

// Exercise the actual request budget and finish_reason handling, not a mocked chat().
function mockMinutes(
  t: TestContext,
  reply: (data: any, body: any) => "invalid" | "length" | "stop",
) {
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      const data = JSON.parse(body.messages[1].content);
      const result = reply(data, body);
      // Even a parseable response must not be accepted after truncation.
      const content =
        result === "invalid"
          ? '{"topics":[],"detailIndices":[]}'
          : minutesFixture(data)!.raw;
      return Response.json({
        choices: [
          {
            finish_reason: result === "length" ? "length" : "stop",
            message: { content },
          },
        ],
      });
    },
  );
}

for (const first of ["invalid", "length"] as const) {
  test(`minutes allow one correction and one truncation retry, ${first} first`, async (t) => {
    const { store, meeting, service, config } = fixture();
    t.after(() => store.close());
    config.contextBudget = 200000;
    config.maxOutputTokens = 16384;
    config.thinkingMode = "enabled";
    const calls: {
      stage: string;
      limit: number;
      thinking: boolean;
      feedback?: string;
    }[] = [];
    mockMinutes(t, (data, body) => {
      calls.push({
        stage: data.minutesTask,
        limit: body.max_tokens,
        thinking: body.chat_template_kwargs?.enable_thinking,
        feedback: data.validationError,
      });
      if (calls.length === 1) return first;
      if (calls.length === 2) return first === "length" ? "invalid" : "length";
      return "stop";
    });
    const job = service.start(meeting.id, "synthesize");
    await idle(service);
    const saved = store.get<Job>("jobs", job.id);
    assert.equal(saved.status, "complete", saved.error ?? undefined);
    assert.deepEqual(
      calls.map((c) => c.stage),
      ["agenda", "agenda", "agenda", "compose", "support", "coverage"],
    );
    assert.ok(calls.every((c) => c.limit === 16384 && c.thinking === true));
    assert.match(calls[2].feedback!, /编号/);
    const minutes = store.get<Meeting>("meetings", meeting.id).analyses[0]
      .minutes![0];
    const audit = JSON.parse(
      String(
        store.db
          .prepare("select value from meta where key=?")
          .get(minutes.auditIds[0])!.value,
      ),
    );
    assert.equal(audit.attempts.length, 3);
    assert.equal(audit.attempts[2].error, null);
  });
}

test("persistent minutes truncation splits only the affected groups and keeps global references", async (t) => {
  const { store, meeting, analysis, service, config } = fixture();
  t.after(() => store.close());
  config.contextBudget = 200000;
  config.maxOutputTokens = 6000;
  analysis.claims = Array.from({ length: 4 }, (_, i) => ({
    ...analysis.claims[0],
    text: `Task ${i}`,
  }));
  store.put("meetings", meeting);
  const completed: Record<string, number[]> = {
    agenda: [],
    support: [],
    coverage: [],
  };
  let compose = 0;
  mockMinutes(t, (data, body) => {
    assert.equal(body.max_tokens, 6000);
    const indices = (data.facts ?? data.proposed ?? []).map(
      (f: { index: number }) => f.index,
    );
    if (indices.length > 2) return "length";
    if (data.minutesTask === "compose") compose++;
    else completed[data.minutesTask].push(...indices);
    return "stop";
  });
  const job = service.start(meeting.id, "synthesize");
  await idle(service);
  const saved = store.get<Job>("jobs", job.id);
  assert.equal(saved.status, "complete", saved.error ?? undefined);
  assert.equal(compose, 1);
  assert.deepEqual(completed, {
    agenda: [0, 1, 2, 3],
    support: [0, 1, 2, 3, 4],
    coverage: [0, 1, 2, 3],
  });
  const minutes = store.get<Meeting>("meetings", meeting.id).analyses[0]
    .minutes![0];
  assert.deepEqual(
    minutes.content.sections[0].items.flatMap((p) => p.sourceIndices),
    [0, 1, 2, 3],
  );
});

test("truncated whole-meeting prose is never saved or split and retry keeps approved priorities", async (t) => {
  const { store, meeting, service } = fixture();
  t.after(() => store.close());
  let fail = true;
  const stages: string[] = [];
  mockMinutes(t, (data) => {
    stages.push(data.minutesTask);
    return fail && data.minutesTask === "compose" ? "length" : "stop";
  });
  const job = service.start(meeting.id, "synthesize");
  await idle(service);
  assert.equal(store.get<Job>("jobs", job.id).status, "failed");
  assert.deepEqual(
    store.get<Meeting>("meetings", meeting.id).analyses,
    meeting.analyses,
  );
  fail = false;
  service.retry(job.id);
  await idle(service);
  assert.equal(store.get<Job>("jobs", job.id).status, "complete");
  assert.deepEqual(stages, [
    "agenda",
    "compose",
    "compose",
    "compose",
    "support",
    "coverage",
  ]);
});

test("retrieval favors quoted missing words over long overlapping tables and unquoted claim text", (t) => {
  const { meeting, analysis, store } = fixture();
  t.after(() => store.close());
  const claim = analysis.claims[0];
  const table = "数据采集接口参数说明 数据采集接口参数说明 记录时间 审批状态";
  for (let i = 0; i < 10; i++)
    analysis.claims.push({
      ...claim,
      kind: "topic",
      text: table + "已归档",
      evidence: [{ frameId: randomUUID(), quote: table }],
    });
  analysis.claims.push({
    ...claim,
    kind: "summary",
    text: "文档状态",
    evidence: [{ frameId: randomUUID(), quote: "已归档" }],
  });
  const candidates = relatedClaimsForMinutes(
    meeting,
    analysis,
    [0],
    "缺少已归档的证据",
    table + "已归档",
    [],
  );
  assert.equal(candidates[0], 11);
  assert.ok(!candidates.includes(0));
});

test("whole-meeting selection merges ordinary topics by ID without demoting protected items", async (t) => {
  const { store, meeting, analysis, service, config } = fixture();
  t.after(() => store.close());
  config.contextBudget = 24000;
  for (let i = 1; i < 16; i++)
    analysis.claims.push({
      ...analysis.claims[0],
      kind: i === 1 ? "decision" : "summary",
      text: `素材${i} ${"测试 ".repeat(55)}`,
      ...(i > 5
        ? { evidence: [{ frameId: randomUUID(), quote: `展示 ${i}` }] }
        : {}),
    });
  store.put("meetings", meeting);
  let selections = 0,
    batches = 0;
  const visited: number[] = [];
  service.chat = async (_s, d: any) => {
    let value;
    if (d.minutesTask === "agenda") {
      batches++;
      value = {
        topics: d.facts.map(({ index }: any) => ({
          kind:
            ["topic", "topic", "risk", "disagreement", "condition", "question"][
              index
            ] ?? "topic",
          text: `主题${index}`,
          sourceIndices: [index],
        })),
        detailIndices: [],
      };
    } else if (d.minutesTask === "priorities") {
      selections++;
      assert.deepEqual(
        d.topics.filter((p: any) => p.locked).map((p: any) => p.id),
        [0, 1, 2, 3, 4, 5],
      );
      value = {
        groups: [{ text: "合并的主体", topicIds: [7, 6] }],
        detailIds: [8, 9, 10, 11, 12, 13, 14, 15],
      };
      if (selections === 1) value.detailIds.push(3, 7);
      else assert.match(d.validationError, /议题/);
    } else if (d.minutesTask === "outline")
      value = { notes: [{ text: "记录", sourceIndices: d.allowedIndices }] };
    else if (d.minutesTask === "compose") {
      assert.deepEqual(
        d.agenda.map((a: any) => a.sourceIndices),
        [[0], [1], [2], [3], [4], [5], [7, 6]],
      );
      assert.deepEqual(d.requiredSourceIndices, [0, 1]);
      value = draft();
      value.sections[0].items = [{ text: "验证接口", sourceIndices: [0, 1] }];
    } else if (d.minutesTask === "coverage") {
      const ids = d.facts.map((f: any) => f.index);
      visited.push(...ids);
      assert.deepEqual(
        d.referenceOnlyIndices,
        ids.filter((i: number) => i >= 8),
      );
      value = {
        missing: d.facts.some((f: any) => f.index === 9)
          ? [{ sourceIndex: 9, reason: "附录细节" }]
          : [],
      };
    } else if (d.minutesTask === "importance") value = { optionalIndices: [9] };
    else return minutesFixture(d)!;
    return { value, raw: JSON.stringify(value) };
  };
  const job = service.start(meeting.id, "synthesize");
  await idle(service);
  const saved = store.get<Job>("jobs", job.id);
  assert.equal(saved.status, "complete", saved.error ?? "");
  assert.ok(batches > 1);
  assert.equal(selections, 2);
  assert.deepEqual(
    visited,
    analysis.claims.map((_, i) => i),
  );
});

for (const valid of [true, false])
  test(`119 batch priorities are compared globally, valid classification=${valid}`, async (t) => {
    const { store, meeting, analysis, service, config } = fixture();
    t.after(() => store.close());
    config.contextBudget = 200000;
    analysis.claims = Array.from({ length: 621 }, (_, i) => ({
      ...analysis.claims[0],
      kind: i < 7 ? "decision" : i < 16 ? "todo" : "summary",
      text: `测试记录 ${i} ${"合成示例 ".repeat(9)}`,
      ...(i >= 122
        ? { evidence: [{ frameId: randomUUID(), quote: `展示 ${i}` }] }
        : {}),
    }));
    store.put("meetings", meeting);
    let selected = 0,
      visited = 0;
    service.chat = async (_s, d: any) => {
      let value;
      if (d.minutesTask === "agenda") {
        const ids: number[] = d.facts.map((f: any) => f.index);
        const chosen = ids.filter((i) => i < 19 || (i >= 122 && i % 5 === 2));
        value = {
          topics: chosen.map((i) => ({
            kind: ["risk", "condition", "disagreement"][i - 16] ?? "topic",
            text: `主题 ${i}`,
            sourceIndices: [i],
          })),
          detailIndices: ids.filter((i) => !chosen.includes(i)),
        };
      } else if (d.minutesTask === "priorities") {
        selected++;
        assert.equal(d.topics.length, 119);
        const ids = d.topics
          .filter((p: any) => !p.locked)
          .map((p: any) => p.id);
        assert.equal(ids.length, 100);
        value = {
          groups: [{ text: "综合展示", topicIds: [19, 118] }],
          detailIds: valid ? ids.slice(1, -1) : [],
        };
      } else if (d.minutesTask === "outline")
        value = {
          notes: [{ text: "合成主题", sourceIndices: d.allowedIndices }],
        };
      else if (d.minutesTask === "compose") {
        assert.equal(d.agenda.length, valid ? 20 : 119);
        if (valid) assert.deepEqual(d.agenda.at(-1).sourceIndices, [122, 617]);
        value = draft();
        value.sections[0].items = d.requiredSourceIndices.map((i: number) => ({
          text: `事项 ${i}`,
          sourceIndices: [i],
        }));
      } else if (d.minutesTask === "coverage") {
        visited += d.facts.length;
        if (valid)
          assert.ok(!d.agenda.some((a: any) => a.sourceIndices.includes(127)));
        value = { missing: [] };
      } else return minutesFixture(d)!;
      return { value, raw: JSON.stringify(value) };
    };
    const job = service.start(meeting.id, "synthesize");
    await idle(service);
    const saved = store.get<Job>("jobs", job.id);
    assert.equal(saved.status, "complete", saved.error ?? "");
    assert.equal(visited, 621);
    assert.equal(selected, valid ? 1 : 3);
  });

function linkedTopic(t: TestContext) {
  const f = fixture();
  t.after(() => f.store.close());
  for (const text of ["有一个登记簿", "先登记，复核后才发货", "逐项批注"]) {
    const s = { ...f.meeting.segments[0], id: randomUUID(), text };
    f.meeting.segments.push(s);
    f.analysis.claims.push({
      ...f.analysis.claims[0],
      kind: "summary",
      text,
      evidence: [{ segmentId: s.id, quote: text }],
    });
  }
  f.store.put("meetings", f.meeting);
  const agenda = {
    topics: [
      { kind: "topic", text: "验证接口", sourceIndices: [0] },
      { kind: "condition", text: "发货条件", sourceIndices: [1, 2] },
    ],
    detailIndices: [3],
  };
  return { ...f, agenda };
}

test("composition flags shared speech evidence without assigning a deadline or merging actions", async (t) => {
  const { store, meeting, analysis, service } = fixture();
  t.after(() => store.close());
  analysis.claims[0].due = "下周";
  analysis.claims.push(
    { ...analysis.claims[0], due: null, text: "验证接口的相关要求" },
    {
      ...analysis.claims[0],
      evidence: [{ segmentId: meeting.segments[0].id, quote: "验证接口" }],
    },
  );
  store.put("meetings", meeting);
  service.chat = async (_s, d: any) => {
    if (d.minutesTask === "compose") {
      assert.deepEqual(d.sharedActionSources, [[0, 1]]);
      assert.deepEqual(
        d.actionDeadlines.map((a: any) => a.due),
        ["下周", null, "下周"],
      );
    }
    return minutesFixture(d)!;
  };
  const job = service.start(meeting.id, "synthesize");
  await idle(service);
  const saved = store.get<Job>("jobs", job.id);
  assert.equal(saved.status, "complete", saved.error ?? "");
});

test("support separates quoted evidence from paraphrases and checks other decisions for conflicts", async (t) => {
  const { store, meeting, service, analysis } = fixture();
  t.after(() => store.close());
  const decision = "确定继续使用旧接口";
  const alternative = "提议切换新接口";
  analysis.claims[0].text = "因为设备检修，下周验证接口";
  for (const [kind, text] of [
    ["decision", decision],
    ["suggestion", alternative],
  ] as const) {
    const segment = { ...meeting.segments[0], id: randomUUID(), text };
    meeting.segments.push(segment);
    analysis.claims.push({
      ...analysis.claims[0],
      kind,
      text,
      evidence: [{ segmentId: segment.id, quote: text }],
    });
  }
  store.put("meetings", meeting);
  const reviewed: number[][] = [];
  service.chat = async (_s, d: any) => {
    let value;
    if (d.minutesTask === "compose") {
      value = draft();
      value.sections[0].title = "讨论";
      value.sections[0].items = analysis.claims.map((c, i) => ({
        text: c.text + (i === 2 ? "，未达成决定" : ""),
        sourceIndices: [i],
      }));
    } else if (d.minutesTask === "support") {
      reviewed.push(d.requiredIndices);
      assert.deepEqual(d.decisionContext, [{ index: 1, quotes: [decision] }]);
      value = {
        reviews: d.proposed.map((p: any) => {
          assert.ok(p.facts.every((f: any) => !("text" in f)));
          if (p.index === 3)
            assert.deepEqual(
              p.facts.map((f: any) => f.index),
              [2],
            );
          return {
            index: p.index,
            supported: !/检修|未达成/.test(p.text),
            reason: "原话没有原因或与最终决定冲突",
          };
        }),
      };
    } else if (d.minutesTask === "revise") {
      assert.ok(!d.candidates.some((f: any) => f.index === 1));
      value = { text: d.issue.index === 1 ? "下周验证接口" : alternative };
    } else return minutesFixture(d)!;
    return { value, raw: JSON.stringify(value) };
  };
  const job = service.start(meeting.id, "synthesize");
  await idle(service);
  const saved = store.get<Job>("jobs", job.id);
  assert.equal(saved.status, "complete", saved.error ?? "");
  assert.deepEqual(reviewed, [
    [0, 1, 2, 3],
    [1, 3],
  ]);
});

test("mixed-source uncertainty survives repair without exposing claim prose or expanding the overview", async (t) => {
  const { store, meeting, service, analysis } = fixture();
  t.after(() => store.close());
  for (const [text, quote] of [
    ["同一对象未确认", "设备有十项"],
    ["明确指向显示设备", "屏幕上的乙设备有十项"],
  ]) {
    const segment = { ...meeting.segments[0], id: randomUUID(), text: quote };
    meeting.segments.push(segment);
    analysis.claims.push({
      ...analysis.claims[0],
      kind: "topic",
      text,
      evidence: [
        { segmentId: segment.id, quote },
        { frameId: randomUUID(), quote: "乙设备：10项" },
      ],
    });
  }
  store.put("meetings", meeting);
  let retries = 0;
  service.chat = async (_s, d: any) => {
    let value;
    if (d.minutesTask === "compose") {
      value = draft();
      value.overview = [{ text: "有误的总览", sourceIndices: [0] }];
      value.sections[0].items.push(
        { text: "错误合并", sourceIndices: [1] },
        { text: "乙设备有十项", sourceIndices: [2] },
      );
    } else if (d.minutesTask === "support") {
      value = {
        reviews: d.proposed.map((p: any) => {
          const fact = p.facts[0];
          assert.equal("text" in fact, false);
          assert.equal(!!fact.uncertainLink, fact.index === 1);
          return {
            index: p.index,
            supported: !["错误合并", "有误的总览"].includes(p.text),
            reason: "原话不足",
          };
        }),
      };
    } else if (d.minutesTask === "revise") {
      if (!d.proposed.headings.length) {
        assert.ok(d.maxOverviewChars <= 220);
        value = {
          text: ++retries === 1 ? "文件清单".repeat(90) : "讨论接口验证",
        };
      } else {
        assert.ok(d.proposed.facts[0].uncertainLink);
        value = { text: "发言提到十项，是否指画面中的乙设备未确认" };
      }
    } else return minutesFixture(d)!;
    return { value, raw: JSON.stringify(value) };
  };
  const job = service.start(meeting.id, "synthesize");
  await idle(service);
  const saved = store.get<Job>("jobs", job.id);
  assert.equal(saved.status, "complete", saved.error ?? "");
  assert.equal(retries, 2);
  assert.equal(
    currentMinutes(store.activeMeeting(meeting.id))!.content.overview[0].text,
    "讨论接口验证",
  );
});

test("an unsupported identity link is repaired even after a positive general evidence review", async (t) => {
  const { store, meeting, analysis, service } = fixture();
  t.after(() => store.close());
  const warning = "画面和口述是否为同一设备未确认";
  const quote = "装置甲有十项";
  const segment = { ...meeting.segments[0], id: randomUUID(), text: quote };
  meeting.segments.push(segment);
  analysis.claims.push({
    ...analysis.claims[0],
    kind: "topic",
    text: warning,
    evidence: [
      { segmentId: segment.id, quote },
      { frameId: randomUUID(), quote: "装置乙：10 项" },
    ],
  });
  store.put("meetings", meeting);
  const checks: number[][] = [];
  const bad = "装置甲（即乙）有十项",
    good = "发言称甲有十项，画面显示乙有十项，是否同一装置未确认";
  let links = 0;
  service.chat = async (_s, d: any) => {
    let value;
    if (d.minutesTask === "compose") {
      value = draft();
      value.sections[0].items.push({ text: bad, sourceIndices: [1] });
    } else if (d.minutesTask === "links") {
      links++;
      assert.deepEqual(
        d.proposed.map((p: any) => p.index),
        [2],
      );
      assert.equal(d.proposed[0].warnings[0].caution, warning);
      value = {
        reviews: [
          {
            index: 2,
            supported: d.proposed[0].text === good,
            reason: "不能从相同数值推断为同一设备",
          },
        ],
      };
    } else if (d.minutesTask === "revise") value = { text: good };
    else {
      if (d.minutesTask === "support") checks.push(d.requiredIndices);
      return minutesFixture(d)!;
    }
    return { value, raw: JSON.stringify(value) };
  };
  const job = service.start(meeting.id, "synthesize");
  await idle(service);
  const saved = store.get<Job>("jobs", job.id);
  assert.equal(saved.status, "complete", saved.error ?? "");
  assert.equal(links, 2);
  assert.deepEqual(checks, [[0, 1, 2], [2]]);
  assert.equal(
    currentMinutes(store.activeMeeting(meeting.id))!.content.sections[0]
      .items[1].text,
    good,
  );
});

test("an agenda cannot relabel an action as a decision", async (t) => {
  const { store, meeting, service } = fixture();
  t.after(() => store.close());
  let calls = 0;
  service.chat = async (_s, d: any) => {
    if (d.minutesTask === "agenda" && ++calls === 1) {
      const value = {
        topics: [{ kind: "decision", text: "验证接口", sourceIndices: [0] }],
        detailIndices: [],
      };
      return { value, raw: JSON.stringify(value) };
    }
    if (d.minutesTask === "agenda")
      assert.match(d.validationError, /分类与原始条目不符/);
    if (d.minutesTask === "compose")
      assert.deepEqual(d.decisionSourceIndices, []);
    return minutesFixture(d)!;
  };
  const job = service.start(meeting.id, "synthesize");
  await idle(service);
  const saved = store.get<Job>("jobs", job.id);
  assert.equal(saved.status, "complete", saved.error ?? "");
  assert.equal(calls, 2);
});

test("agenda labels do not confer decision eligibility or require a retry for a real decision", async (t) => {
  const { store, meeting, service, analysis } = fixture();
  t.after(() => store.close());
  analysis.claims.push({ ...analysis.claims[0], kind: "decision" });
  store.put("meetings", meeting);
  let calls = 0;
  service.chat = async (_s, d: any) => {
    if (d.minutesTask === "agenda") {
      calls++;
      const value = {
        topics: [
          { kind: "todo", text: "待办", sourceIndices: [0] },
          { kind: "decision", text: "决策", sourceIndices: [1] },
        ],
        detailIndices: [],
      };
      return { value, raw: JSON.stringify(value) };
    }
    if (d.minutesTask === "compose") {
      assert.deepEqual(d.decisionSourceIndices, [1]);
      assert.deepEqual(d.requiredSourceIndices, [0, 1]);
      assert.deepEqual(
        d.agenda.map((a: any) => a.kind),
        ["topic", "topic"],
      );
    }
    return minutesFixture(d)!;
  };
  const job = service.start(meeting.id, "synthesize");
  await idle(service);
  const saved = store.get<Job>("jobs", job.id);
  assert.equal(saved.status, "complete", saved.error ?? "");
  assert.equal(calls, 1);
});

test("repairing an unsupported coverage edit can cite a sibling instead of deleting the condition", async (t) => {
  const { store, meeting, service, agenda } = linkedTopic(t);
  const checks: number[][] = [];
  let edits = 0;
  service.chat = async (_s, d: any) => {
    let value;
    if (d.minutesTask === "agenda") value = agenda;
    else if (d.minutesTask === "compose") {
      value = draft();
      value.sections[0].items.push({
        text: "有一个登记簿",
        sourceIndices: [1],
      });
    } else if (d.minutesTask === "coverage")
      value = {
        missing: edits ? [] : [{ sourceIndex: 1, reason: "发货条件" }],
      };
    else if (d.minutesTask === "support") {
      value = {
        reviews: d.proposed.map((p: any) => {
          const ids = p.facts.map((f: any) => f.index);
          if (ids.includes(1)) checks.push(ids);
          return {
            index: p.index,
            supported: !p.text.includes("复核") || ids.includes(2),
            reason: "未引用发货条件",
          };
        }),
      };
    } else if (d.minutesTask === "revise") {
      edits++;
      assert.equal(d.minimal, false);
      assert.equal(d.candidates[0].evidence[0].quote, "先登记，复核后才发货");
      value = {
        text: "有登记簿，先登记，复核后才发货",
        addSourceIndices: edits === 1 ? [] : [1, 2, 2, 1],
      };
    } else return minutesFixture(d)!;
    return { value, raw: JSON.stringify(value) };
  };
  const job = service.start(meeting.id, "synthesize");
  await idle(service);
  const saved = store.get<Job>("jobs", job.id);
  assert.equal(saved.status, "complete", saved.error ?? "");
  assert.deepEqual(checks, [[1], [1], [1, 2]]);
});

test("failed citation repair and a rejected standalone replacement never clear a gap", async (t) => {
  const { store, meeting, service, agenda } = linkedTopic(t);
  let coverage = 0,
    additions = 0;
  const modes: boolean[] = [];
  service.chat = async (_s, d: any) => {
    let value;
    if (d.minutesTask === "agenda") value = agenda;
    else if (d.minutesTask === "compose") {
      value = draft();
      value.sections[0].items.push({ text: "登记簿", sourceIndices: [1] });
    } else if (d.minutesTask === "coverage") {
      coverage++;
      assert.ok(d.facts.some((f: any) => f.index === 1));
      value = {
        missing:
          coverage === 1 || coverage >= 4
            ? [{ sourceIndex: 1, reason: "缺少发货条件" }]
            : [],
      };
    } else if (d.minutesTask === "support") {
      value = {
        reviews: d.proposed.map((p: any) => ({
          index: p.index,
          supported: !p.text.includes("错误"),
          reason: "无引文支持",
        })),
      };
    } else if (d.minutesTask === "revise") {
      modes.push(d.minimal);
      value = { text: d.minimal ? "有一个登记簿" : `错误条件 ${modes.length}` };
    } else if (d.minutesTask === "supplement") {
      additions++;
      value = {
        addition: {
          sectionIndex: 0,
          text: "错误的独立补写",
          sourceIndices: [2],
        },
      };
    } else return minutesFixture(d)!;
    return { value, raw: JSON.stringify(value) };
  };
  const job = service.start(meeting.id, "synthesize");
  await idle(service);
  const saved = store.get<Job>("jobs", job.id);
  assert.equal(additions, 1);
  assert.deepEqual(modes.slice(0, 3), [false, false, true]);
  assert.ok(coverage >= 4);
  assert.equal(saved.status, "failed");
  assert.deepEqual(saved.brief?.missing, [1]);
  assert.ok(!saved.brief?.items.some((i) => i.point.sourceIndices.includes(2)));
  assert.equal(currentMinutes(store.activeMeeting(meeting.id)), undefined);
});

test("a supplement cites only direct topic evidence and keeps the original gap identity", async (t) => {
  const { store, meeting, service, agenda } = linkedTopic(t);
  let checks = 0,
    edits = 0,
    supplements = 0;
  service.chat = async (_s, d: any) => {
    let value;
    if (d.minutesTask === "agenda") value = agenda;
    else if (d.minutesTask === "compose") value = draft();
    else if (d.minutesTask === "coverage") {
      checks++;
      if (checks > 1) assert.ok(d.facts.some((f: any) => f.index === 1));
      value = {
        missing:
          checks < 3 ? [{ sourceIndex: 1, reason: "不能遗漏先后顺序" }] : [],
      };
    } else if (d.minutesTask === "supplement") {
      supplements++;
      assert.deepEqual(
        d.candidates.map((c: any) => c.index),
        [2],
      );
      value = {
        addition: {
          sectionIndex: 0,
          text: "复核后发货",
          sourceIndices: supplements === 1 ? [3] : [2],
        },
      };
    } else if (d.minutesTask === "revise") {
      edits++;
      assert.deepEqual(
        d.proposed.facts.map((c: any) => c.index),
        [2],
      );
      value = { text: "先登记，复核后才发货" };
    } else return minutesFixture(d)!;
    return { value, raw: JSON.stringify(value) };
  };
  const job = service.start(meeting.id, "synthesize");
  await idle(service);
  const saved = store.get<Job>("jobs", job.id);
  assert.equal(saved.status, "complete", saved.error ?? "");
  assert.equal(supplements, 2);
  assert.equal(edits, 1);
  assert.deepEqual(
    currentMinutes(store.activeMeeting(meeting.id))!.content.sections[0].items,
    [point, { text: "先登记，复核后才发货", sourceIndices: [2] }],
  );
});

for (const status of [
  "corrected",
  "disagreement",
  "pending",
  "invalid",
  "rejected",
] as const) {
  test(`conflicting numeric reviews reconcile with transcript evidence: ${status}`, async (t) => {
    const { store, meeting, analysis, service } = fixture();
    t.after(() => store.close());
    const source = {
      ...meeting.segments[0],
      id: randomUUID(),
      start: 10,
      end: 12,
      text: "建议延迟控制在四五毫秒以内",
    };
    const extra = {
      ...source,
      id: randomUUID(),
      start: 12,
      end: 15,
      speaker: status === "disagreement" ? "speaker-2" : source.speaker,
      text: "接口延迟建议上限为四毫秒",
    };
    meeting.segments.push(source, extra);
    analysis.claims.push({
      ...analysis.claims[0],
      kind: "suggestion",
      text: "延迟上限为4毫秒",
      evidence: [{ segmentId: source.id, quote: source.text }],
    });
    store.put("meetings", meeting);
    let rounds = 0,
      reconciled = 0,
      checked = 0,
      verified = false;
    const pending = status === "pending";
    const text = pending
      ? "建议限制延迟，具体上限待确认"
      : status === "disagreement"
        ? "延迟上限有分歧，分别建议四五毫秒和四毫秒"
        : "建议接口延迟上限为4毫秒";
    service.chat = async (_system, data: any) => {
      let value;
      if (data.minutesTask === "compose") {
        value = draft();
        value.sections[0].items.push({
          text: analysis.claims[1].text,
          sourceIndices: [1],
        });
      } else if (data.minutesTask === "support") {
        value = {
          reviews: data.proposed.map((p: any) => {
            if (p.text === text) {
              assert.ok(verified);
              if (status === "disagreement") {
                assert.deepEqual(p.facts[0].sourceSpeakers, [
                  "speaker-1",
                  "speaker-2",
                ]);
                assert.equal(p.facts[0].groupPerson, null);
              }
              assert.equal(
                p.facts[0].evidence.some((e: any) => e.quote === extra.text),
                !pending,
              );
              checked++;
            }
            return {
              index: p.index,
              supported: p.text !== analysis.claims[1].text,
              reason: "原引文里的上限有歧义",
            };
          }),
        };
      } else if (data.minutesTask === "coverage") {
        rounds++;
        const fact = data.facts.find((f: any) => f.index === 1);
        if (verified) {
          assert.equal(fact.text, text);
          assert.equal(fact.evidence[0].quote, source.text);
          assert.equal(fact.resolution, status);
          assert.deepEqual(data.gaps, []);
        }
        value = {
          missing:
            rounds === 1 || verified
              ? []
              : [{ sourceIndex: 1, reason: "应恢复4毫秒" }],
        };
      } else if (data.minutesTask === "revise")
        value = { text: "上限为四五毫秒" };
      else if (data.minutesTask === "reconcile") {
        reconciled++;
        assert.ok(data.candidates.some((s: any) => s.id === extra.id));
        value = {
          status:
            status === "invalid" || status === "rejected"
              ? "corrected"
              : status,
          text,
          segmentIds: pending
            ? []
            : [status === "invalid" ? randomUUID() : extra.id],
          edits: data.points.map((p: any) => ({ index: p.index, text })),
        };
      } else if (data.minutesTask === "verifyResolution") {
        assert.equal(
          data.evidence.some((e: any) => e.quote === extra.text),
          !pending,
        );
        verified = status !== "rejected";
        value = { supported: verified };
      } else if (data.minutesTask === "supplement") value = { addition: null };
      else return minutesFixture(data)!;
      return { value, raw: JSON.stringify(value) };
    };
    const job = service.start(meeting.id, "synthesize");
    await idle(service);
    const result = store.activeMeeting(meeting.id);
    const saved = store.get<Job>("jobs", job.id);
    const minutes = currentMinutes(result);
    assert.ok(reconciled > 0);
    if (status === "invalid" || status === "rejected") {
      assert.equal(saved.status, "failed");
      assert.equal(minutes, undefined);
      return;
    }
    assert.equal(saved.status, "complete", saved.error ?? "");
    assert.equal(reconciled, 1);
    assert.equal(checked, 1);
    assert.equal(rounds, 3);
    assert.deepEqual(result.analyses[0].claims, analysis.claims);
    assert.deepEqual(
      minutes!.content.sections[0].items.map((p) => p.text),
      [point.text, text],
    );
    assert.equal(minutes!.resolutions?.[0].status, status);
    for (const scope of ["minutes", "full"] as const) {
      const md = markdown(result, analysis.id, undefined, { scope });
      assert.ok(md.includes(text));
      assert.ok(md.includes(pending ? "待确认" : extra.text));
    }
  });
}

test("a disputed correction falls back once, merges duplicates and keeps review metadata through restore", async (t) => {
  const { root, store, meeting, analysis, service } = fixture();
  t.after(() => store.close());
  const original = "接口响应应在五秒内";
  const corrected = "建议五秒内响应";
  const pending = "建议限制响应时间，具体秒数待确认";
  const extra = {
    ...meeting.segments[0],
    id: randomUUID(),
    text: "接口响应时间还要确认。",
  };
  meeting.segments.push(extra);
  analysis.claims[0] = {
    ...analysis.claims[0],
    kind: "suggestion",
    text: original,
  };
  store.put("meetings", meeting);
  const attempts: boolean[] = [];
  const reviews: string[][] = [];
  service.chat = async (_system, d: any) => {
    let value;
    if (d.minutesTask === "compose") {
      const p = { text: original, sourceIndices: [0] };
      value = {
        overview: [p],
        sections: [{ title: "接口", items: [p, p], children: [] }],
      };
    } else if (d.minutesTask === "support") {
      reviews.push(d.proposed.map((p: any) => p.text));
      value = {
        reviews: d.proposed.map((p: any) => ({
          index: p.index,
          supported: p.text !== corrected,
          reason: "秒数没有明确依据",
        })),
      };
    } else if (d.minutesTask === "coverage") {
      value = {
        missing: !d.facts[0].resolution
          ? [{ sourceIndex: 0, reason: "原话有歧义", conflict: true }]
          : [],
      };
    } else if (d.minutesTask === "reconcile") {
      const fallback = d.issues.pendingOnly;
      attempts.push(fallback);
      const text = fallback ? pending : corrected;
      value = {
        text,
        status: fallback ? "pending" : "corrected",
        segmentIds: [extra.id],
        edits: d.points.map((p: any) => ({
          index: p.index,
          text: p.index === 2 ? null : text,
        })),
      };
    } else if (d.minutesTask === "verifyResolution")
      value = { supported: true };
    else return minutesFixture(d)!;
    return { value, raw: JSON.stringify(value) };
  };
  const job = service.start(meeting.id, "synthesize");
  await idle(service);
  const saved = store.get<Job>("jobs", job.id);
  assert.equal(saved.status, "complete", saved.error ?? "");
  assert.equal(saved.step, "已完成，有 1 项待确认");
  assert.deepEqual(attempts, [false, true]);
  assert.deepEqual(reviews, [
    [original, original, original],
    [corrected, corrected],
    [pending, pending],
  ]);
  const minutes = currentMinutes(store.activeMeeting(meeting.id))!;
  assert.equal(minutes.resolutions![0].status, "pending");
  assert.equal(minutes.content.sections[0].items.length, 1);
  const file = join(root, "versions.tar.gz");
  await backup(store, root, file);
  const restored = new Store(
    join(await stageRestore(file, root), "library.sqlite"),
  );
  t.after(() => restored.close());
  assert.deepEqual(currentMinutes(restored.activeMeeting(meeting.id)), minutes);
});

test("a recurring qualification can be split off without dropping the original fact", async (t) => {
  const { store, meeting, service, agenda } = linkedTopic(t);
  let checks = 0,
    edits = 0;
  const audited: string[] = [];
  service.chat = async (_s, d: any) => {
    let value;
    if (d.minutesTask === "agenda") value = agenda;
    else if (d.minutesTask === "compose") {
      value = draft();
      value.sections[0].items.push({ text: "登记簿", sourceIndices: [1] });
    } else if (d.minutesTask === "coverage")
      value = {
        missing:
          ++checks < 3 ? [{ sourceIndex: 1, reason: "缺少发货条件" }] : [],
      };
    else if (d.minutesTask === "revise") {
      edits++;
      value = { text: "有一个登记簿" };
    } else if (d.minutesTask === "supplement") {
      assert.equal(d.fact.index, 1);
      value = {
        addition: {
          sectionIndex: 0,
          text: "先登记，复核后才发货",
          sourceIndices: [2],
        },
      };
    } else {
      if (d.minutesTask === "support")
        audited.push(...d.proposed.map((p: any) => p.text));
      return minutesFixture(d)!;
    }
    return { value, raw: JSON.stringify(value) };
  };
  const job = service.start(meeting.id, "synthesize");
  await idle(service);
  const saved = store.get<Job>("jobs", job.id);
  assert.equal(saved.status, "complete", saved.error ?? "");
  assert.equal(edits, 1);
  assert.equal(audited.at(-1), "先登记，复核后才发货");
  assert.deepEqual(
    currentMinutes(
      store.activeMeeting(meeting.id),
    )!.content.sections[0].items.map((p) => p.sourceIndices),
    [[0], [1], [2]],
  );
});

test("coverage stops discovering unrelated screen rows after the first full review", async (t) => {
  const { store, meeting, analysis, service } = fixture();
  t.after(() => store.close());
  for (let i = 1; i <= 5; i++)
    analysis.claims.push({
      ...analysis.claims[0],
      kind: "summary",
      text: `画面第 ${i} 行`,
      evidence: [{ frameId: randomUUID(), quote: `第 ${i} 行` }],
    });
  store.put("meetings", meeting);
  const batches: number[][] = [];
  const added: number[] = [];
  service.chat = async (_s, data: any) => {
    let value;
    if (data.minutesTask === "agenda")
      value = {
        topics: [{ kind: "topic", text: "验证接口", sourceIndices: [0, 2] }],
        detailIndices: [1, 3, 4, 5],
      };
    else if (data.minutesTask === "compose") value = draft();
    else if (data.minutesTask === "coverage") {
      const ids = data.facts.map((f: any) => f.index);
      batches.push(ids);
      const row = ids.find((i: number) => i > 0 && !added.includes(i));
      value = {
        missing: row ? [{ sourceIndex: row, reason: "还缺一行" }] : [],
      };
    } else if (data.minutesTask === "importance")
      value = { optionalIndices: [] };
    else if (data.minutesTask === "supplement") {
      added.push(data.fact.index);
      value = { addition: { sectionIndex: 0, text: data.fact.text } };
    } else return minutesFixture(data)!;
    return { value, raw: JSON.stringify(value) };
  };
  const job = service.start(meeting.id, "synthesize");
  await idle(service);
  const saved = store.get<Job>("jobs", job.id);
  assert.equal(saved.status, "complete", saved.error ?? "");
  assert.deepEqual(batches, [[0, 1, 2, 3, 4, 5], [1]]);
  assert.deepEqual(added, [1]);
});

test("a newly identified opposing view is adjudicated once and stays required through repair", async (t) => {
  const { store, meeting, analysis, service } = fixture();
  t.after(() => store.close());
  const views = ["建议立即上线", "另一方因回滚风险建议延期"];
  for (const text of views) {
    const segment = { ...meeting.segments[0], id: randomUUID(), text };
    meeting.segments.push(segment);
    analysis.claims.push({
      ...analysis.claims[0],
      kind: "suggestion",
      text,
      evidence: [{ segmentId: segment.id, quote: text }],
    });
  }
  store.put("meetings", meeting);
  let adjudications = 0,
    checks = 0;
  const reviewed: string[] = [];
  service.chat = async (_s, data: any) => {
    let value;
    if (data.minutesTask === "agenda")
      value = {
        topics: [
          { kind: "topic", text: "验证接口", sourceIndices: [0] },
          {
            kind: "disagreement",
            text: "上线时间仍有分歧",
            sourceIndices: [1],
          },
        ],
        detailIndices: [2],
      };
    else if (data.minutesTask === "compose") {
      value = draft();
      value.sections[0].title = "讨论";
      value.sections[0].items.push({ text: views[0], sourceIndices: [1] });
    } else if (data.minutesTask === "coverage") {
      checks++;
      value = {
        missing: checks < 3 ? [{ sourceIndex: 2, reason: "遗漏反对理由" }] : [],
      };
    } else if (data.minutesTask === "importance") {
      adjudications++;
      assert.deepEqual(
        data.issues.map((i: any) => i.sourceIndex),
        [2],
      );
      // Even a mistaken second opinion must not discard a spoken objection.
      value = { optionalIndices: [2] };
    } else if (data.minutesTask === "supplement") {
      assert.match(data.issue.reason, /Reviewers disagree/);
      value = { addition: { sectionIndex: 0, text: "另一方建议延期" } };
    } else if (data.minutesTask === "revise") value = { text: views[1] };
    else {
      if (data.minutesTask === "support")
        reviewed.push(...data.proposed.map((p: any) => p.text));
      return minutesFixture(data)!;
    }
    return { value, raw: JSON.stringify(value) };
  };
  const job = service.start(meeting.id, "synthesize");
  await idle(service);
  const saved = store.get<Job>("jobs", job.id);
  assert.equal(saved.status, "complete", saved.error ?? "");
  assert.equal(adjudications, 1);
  assert.equal(checks, 3);
  assert.deepEqual(reviewed.slice(-2), ["另一方建议延期", views[1]]);
  assert.deepEqual(
    currentMinutes(store.activeMeeting(meeting.id))!
      .content.sections[0].items.slice(1)
      .map((p) => p.text),
    views,
  );
});

test("rewriting a point cannot silently remove an indirectly covered screen risk", async (t) => {
  const { store, meeting, analysis, service } = fixture();
  t.after(() => store.close());
  const risk = "备用接口存在超时风险";
  analysis.claims.push({
    ...analysis.claims[0],
    kind: "summary",
    text: risk,
    evidence: [{ frameId: randomUUID(), quote: risk }],
  });
  store.put("meetings", meeting);
  const topics = [
    { kind: "topic", text: "验证接口", sourceIndices: [0] },
    { kind: "risk", text: risk, sourceIndices: [1] },
  ];
  let checks = 0;
  service.chat = async (_s, data: any) => {
    let value;
    if (data.minutesTask === "agenda") value = { topics, detailIndices: [] };
    else if (data.minutesTask === "compose") {
      assert.deepEqual(data.agenda, topics);
      value = draft();
      value.overview = [{ text: "讨论了接口", sourceIndices: [0, 1] }];
      value.sections[0].title = "进展";
      value.sections[0].items = [
        { text: `验证接口，${risk}`, sourceIndices: [0] },
      ];
    } else if (data.minutesTask === "support" && checks === 0) {
      value = {
        reviews: data.proposed.map((p: any) => ({
          index: p.index,
          supported: p.index === 0,
          reason: "当前引文仅支持验证动作",
        })),
      };
    } else if (data.minutesTask === "revise") value = { text: "下周验证接口" };
    else if (data.minutesTask === "coverage") {
      checks++;
      const absent =
        data.agenda.some((a: any) => a.kind === "risk") &&
        !JSON.stringify(data.minutes.sections).includes(risk);
      value = {
        missing: absent ? [{ sourceIndex: 1, reason: "缺少风险" }] : [],
      };
    } else if (data.minutesTask === "supplement")
      value = { addition: { sectionIndex: 0, text: risk } };
    else if (data.minutesTask === "importance")
      assert.fail("a fixed risk cannot be waived");
    else return minutesFixture(data)!;
    return { value, raw: JSON.stringify(value) };
  };
  const job = service.start(meeting.id, "synthesize");
  await idle(service);
  const saved = store.get<Job>("jobs", job.id);
  assert.equal(saved.status, "complete", saved.error ?? "");
  assert.equal(checks, 3);
  assert.deepEqual(
    currentMinutes(
      store.activeMeeting(meeting.id),
    )!.content.sections[0].items.map((p) => p.sourceIndices),
    [[0], [1]],
  );
});

test("a supporting screen condition stays protected and reopens its related takeaway", async (t) => {
  const { store, meeting, analysis, service } = fixture();
  t.after(() => store.close());
  const condition = "仅在低负载下通过";
  analysis.claims.push(
    { ...analysis.claims[0], kind: "topic", text: "接口验证条件" },
    {
      ...analysis.claims[0],
      kind: "summary",
      text: condition,
      evidence: [{ frameId: randomUUID(), quote: condition }],
    },
  );
  store.put("meetings", meeting);
  const scopes: number[][] = [];
  service.chat = async (_s, data: any) => {
    let value;
    if (data.minutesTask === "agenda")
      value = {
        topics: [
          { kind: "topic", text: "验证接口", sourceIndices: [0] },
          { kind: "condition", text: condition, sourceIndices: [1, 2] },
        ],
        detailIndices: [],
      };
    else if (data.minutesTask === "compose") value = draft();
    else if (data.minutesTask === "coverage") {
      scopes.push(data.facts.map((f: any) => f.index));
      if (scopes.length === 2) {
        assert.deepEqual(
          data.agenda.map((a: any) => a.kind),
          ["condition"],
        );
        assert.deepEqual(
          data.gaps.map((g: any) => g.sourceIndex),
          [2],
        );
      }
      value = {
        missing:
          scopes.length === 1 ? [{ sourceIndex: 2, reason: "测试条件" }] : [],
      };
    } else if (data.minutesTask === "importance")
      value = { optionalIndices: [2] };
    else if (data.minutesTask === "supplement")
      value = {
        addition: { sectionIndex: 0, text: condition, sourceIndices: [2] },
      };
    else return minutesFixture(data)!;
    return { value, raw: JSON.stringify(value) };
  };
  const job = service.start(meeting.id, "synthesize");
  await idle(service);
  const saved = store.get<Job>("jobs", job.id);
  assert.equal(saved.status, "complete", saved.error ?? "");
  assert.deepEqual(scopes, [
    [0, 1, 2],
    [1, 2],
  ]);
});

test("repeated evidence failures switch to a minimal statement and recheck it", async (t) => {
  const { store, meeting, service } = fixture();
  t.after(() => store.close());
  const modes: boolean[] = [];
  const checked: string[] = [];
  service.chat = async (_s, data: any) => {
    let value;
    if (data.minutesTask === "compose") {
      value = draft();
      value.sections[0].items = [
        { text: "因升级下周验证接口", sourceIndices: [0] },
      ];
    } else if (data.minutesTask === "support") {
      checked.push(...data.proposed.map((p: any) => p.text));
      value = {
        reviews: data.proposed.map((p: any) => ({
          index: p.index,
          supported: !p.headings.length || p.text === "下周验证接口",
          reason: "原话没有说明验证的原因",
        })),
      };
    } else if (data.minutesTask === "revise") {
      modes.push(!!data.minimal);
      if (data.minimal) assert.deepEqual(data.candidates, []);
      // A no-op first repair must not spend every remaining round on the same request.
      value = { text: data.minimal ? "下周验证接口" : data.proposed.text };
    } else return minutesFixture(data)!;
    return { value, raw: JSON.stringify(value) };
  };
  const job = service.start(meeting.id, "synthesize");
  await idle(service);
  const saved = store.get<Job>("jobs", job.id);
  assert.equal(saved.status, "complete", saved.error ?? "");
  assert.deepEqual(modes, [false, true]);
  assert.deepEqual(checked.slice(-2), ["因升级下周验证接口", "下周验证接口"]);
  assert.deepEqual(
    currentMinutes(store.activeMeeting(meeting.id))!.content.sections[0].items,
    [{ text: "下周验证接口", sourceIndices: [0] }],
  );
});

test("multiple rejections and omissions are patched without rewriting approved points", async (t) => {
  const { store, meeting, analysis, service, config } = fixture();
  t.after(() => store.close());
  config.contextBudget = 90000;
  const speech = analysis.claims[0];
  const near = { ...meeting.segments[0], id: randomUUID(), text: "相关说明" };
  meeting.segments.push(near);
  analysis.claims.push(
    {
      ...speech,
      kind: "topic",
      text: "说明",
      evidence: [{ segmentId: near.id, quote: near.text }],
    },
    ...Array.from({ length: 4 }, (_, i) => ({
      ...speech,
      kind: "summary" as const,
      text: `材料 ${i}`,
      evidence: [{ frameId: randomUUID(), quote: `材料 ${i}` }],
    })),
    {
      ...speech,
      kind: "topic",
      text: "接口手册",
      evidence: [{ frameId: randomUUID(), quote: "接口手册" }],
    },
  );
  store.put("meetings", meeting);
  let drafts = 0,
    checks = 0;
  const reviews: number[][] = [],
    changes: number[] = [],
    supplements: number[] = [];
  service.chat = async (_s, data: any) => {
    let value;
    if (data.minutesTask === "compose") {
      drafts++;
      value = {
        overview: [point],
        sections: [
          {
            title: "项目进展",
            items: [
              point,
              ...Array.from({ length: 5 }, (_, i) => ({
                text: `错误 ${i} 接口手册`,
                sourceIndices: [0],
              })),
            ],
            children: [],
          },
          { title: "后续待办", items: [point], children: [] },
        ],
      };
    } else if (data.minutesTask === "support") {
      reviews.push(data.proposed.map((p: any) => p.index));
      value = {
        reviews: data.proposed.map((p: any) => ({
          index: p.index,
          supported: !p.text.startsWith("错误"),
          reason: "缺少接口手册依据",
        })),
      };
    } else if (data.minutesTask === "coverage") {
      value = {
        missing:
          ++checks === 1
            ? [2, 3, 4, 5].map((sourceIndex) => ({
                sourceIndex,
                reason: "画面资料",
              }))
            : [],
      };
    } else if (data.minutesTask === "importance") {
      assert.deepEqual(
        data.issues.map((x: any) => x.sourceIndex),
        [2, 3, 4, 5],
      );
      assert.equal(data.validationError, undefined);
      value = { optionalIndices: [3, 4, 5], minutes: { sections: [] } };
    } else if (data.minutesTask === "revise") {
      changes.push(data.issue.index);
      assert.ok(data.candidates.some((f: any) => f.index === 1));
      assert.ok(data.candidates.some((f: any) => f.index === 6));
      value = { text: `修正 ${data.issue.index}`, addSourceIndices: [6] };
    } else if (data.minutesTask === "supplement") {
      supplements.push(data.fact.index);
      value = {
        addition: { sectionIndex: 0, text: "重要资料", sourceIndices: [2] },
      };
    } else return minutesFixture(data)!;
    return { value, raw: JSON.stringify(value) };
  };
  const job = service.start(meeting.id, "synthesize");
  await idle(service);
  const done = store.get<Job>("jobs", job.id);
  assert.equal(done.status, "complete", done.error ?? "");
  assert.equal(drafts, 1);
  assert.deepEqual(changes, [2, 3, 4, 5, 6]);
  assert.deepEqual(supplements, [2]);
  assert.deepEqual(reviews, [
    [0, 1, 2, 3, 4, 5, 6, 7],
    [2, 3, 4, 5, 6, 7],
  ]);
  assert.equal(checks, 2);
  const content = currentMinutes(store.activeMeeting(meeting.id))!.content;
  assert.deepEqual(content.sections[0].items[1].sourceIndices, [0, 6]);
  assert.deepEqual(content.sections[1].items, [point]);
});

test("unresolvable edits retain only checked excerpts, never an invented citation or formal minutes", async (t) => {
  const { store, meeting, analysis, service } = fixture();
  t.after(() => store.close());
  analysis.claims.push({
    ...analysis.claims[0],
    kind: "topic",
    text: "可以保留的议题",
  });
  store.put("meetings", meeting);
  let attempts = 0;
  service.chat = async (_s, data: any) => {
    let value;
    if (data.minutesTask === "support")
      value = {
        reviews: data.proposed.map((p: any) => ({
          index: p.index,
          supported: p.index !== 1,
          reason: "不明确的执行方",
        })),
      };
    else if (data.minutesTask === "revise") {
      attempts++;
      assert.ok(data.candidates.every((c: any) => c.index === 1));
      value = { text: "错误引用", addSourceIndices: [999] };
    } else return minutesFixture(data)!;
    return { value, raw: JSON.stringify(value) };
  };
  const j = service.start(meeting.id, "synthesize");
  await idle(service);
  const saved = store.get<Job>("jobs", j.id);
  assert.equal(saved.status, "failed");
  assert.ok(attempts > 1);
  assert.deepEqual(
    saved.brief?.items.map((i) => i.point.sourceIndices),
    [[1]],
  );
  assert.equal(saved.brief?.rejected, 1);
  assert.deepEqual(store.activeMeeting(meeting.id).analyses, [analysis]);
});

test("one malformed repair cannot block the next point or count as approved", async (t) => {
  const { store, meeting, analysis, service } = fixture();
  t.after(() => store.close());
  analysis.claims.push({
    ...analysis.claims[0],
    kind: "topic",
    text: "另一个待修订议题",
  });
  store.put("meetings", meeting);
  const revised = new Set<number>();
  const reviewed: number[][] = [];
  service.chat = async (_system, data: any) => {
    let value;
    if (data.minutesTask === "support") {
      reviewed.push(data.requiredIndices);
      value = {
        reviews: data.proposed.map((p: any) => ({
          index: p.index,
          supported: p.index === 0 || p.text === "修正后",
          reason: "范围不明确",
        })),
      };
    } else if (data.minutesTask === "revise") {
      revised.add(data.issue.index);
      value = data.issue.index === 1 ? {} : { text: "修正后" };
    } else return minutesFixture(data)!;
    return { value, raw: JSON.stringify(value) };
  };
  const job = service.start(meeting.id, "synthesize");
  await idle(service);
  const saved = store.get<Job>("jobs", job.id);
  assert.deepEqual([...revised], [1, 2]);
  assert.deepEqual(reviewed, [[0, 1, 2], [2]]);
  assert.equal(saved.status, "failed");
  assert.deepEqual(
    saved.brief?.items.map((i) => i.point.text),
    ["修正后"],
  );
  assert.equal(currentMinutes(store.activeMeeting(meeting.id)), undefined);
});

test("a new coverage dispute reopens even a cached approval for the exact same point", async (t) => {
  const { store, meeting, service } = fixture();
  t.after(() => store.close());
  let reviews = 0,
    coverage = 0;
  service.chat = async (_s, data: any) => {
    let value;
    if (data.minutesTask === "coverage")
      value = {
        missing:
          ++coverage === 1
            ? [{ sourceIndex: 0, reason: "missing timing" }]
            : [],
      };
    else if (data.minutesTask === "support") {
      reviews++;
      if (reviews === 2) assert.equal(data.recheckRound, 2);
      return minutesFixture(data)!;
    } else if (data.minutesTask === "revise")
      value = { text: data.proposed.text };
    else return minutesFixture(data)!;
    return { value, raw: JSON.stringify(value) };
  };
  const job = service.start(meeting.id, "synthesize");
  await idle(service);
  assert.equal(store.get<Job>("jobs", job.id).status, "complete");
  assert.equal(reviews, 2);
  assert.equal(coverage, 2);
});

test("coverage cannot waive a speech action even when it flags screen details in the same batch", async (t) => {
  const { store, meeting, analysis, service } = fixture();
  t.after(() => store.close());
  analysis.claims.push({
    ...analysis.claims[0],
    kind: "summary",
    text: "画面细节",
    evidence: [{ frameId: randomUUID(), quote: "测试" }],
  });
  store.put("meetings", meeting);
  let verdicts = 0;
  const disputed: number[] = [];
  service.chat = async (_s, data: any) => {
    let value;
    if (data.minutesTask === "coverage")
      value = {
        missing: [0, 1].map((sourceIndex) => ({
          sourceIndex,
          reason: "缺少重要限定",
        })),
      };
    else if (data.minutesTask === "importance") {
      verdicts++;
      assert.deepEqual(
        data.issues.map((x: any) => x.sourceIndex),
        [1],
      );
      value = { optionalIndices: [0, 1] };
    } else if (data.minutesTask === "revise") {
      disputed.push(data.proposed.facts[0].index);
      value = { text: `修订 ${disputed.length}` };
    } else return minutesFixture(data)!;
    return { value, raw: JSON.stringify(value) };
  };
  const j = service.start(meeting.id, "synthesize");
  await idle(service);
  assert.equal(store.get<Job>("jobs", j.id).status, "failed");
  assert.ok(verdicts > 1);
  assert.deepEqual(disputed, [0, 1, 0, 1, 0, 1]);
  assert.match(store.get<Job>("jobs", j.id).error!, /未通过依据或覆盖核对/);
  assert.equal(currentMinutes(store.activeMeeting(meeting.id)), undefined);
});

test("extra positive fact reviews preserve a rejected point and its targeted revision", async (t) => {
  const { store, meeting, analysis, service, config } = fixture();
  t.after(() => store.close());
  config.contextBudget = 100000;
  const facts = Array.from({ length: 9 }, (_, i) => i + 6);
  for (let i = 1; i <= 14; i++)
    analysis.claims.push({
      ...analysis.claims[0],
      kind: "topic",
      text: `Fact ${i}`,
    });
  const items = Array.from({ length: 5 }, (_, i) => ({
    text: `Item ${i}`,
    sourceIndices: [i],
  }));
  items[0].sourceIndices.push(...facts);
  store.put("meetings", meeting);
  let drafts = 0,
    coverage = 0,
    revisions = 0;
  const batches: number[][] = [];
  service.chat = async (_system, data: any) => {
    let value;
    if (data.minutesTask === "compose") {
      items[4].text = `Draft ${++drafts}`;
      value = {
        overview: [point],
        sections: [
          { title: "进展", items: structuredClone(items), children: [] },
        ],
      };
    } else if (data.minutesTask === "support") {
      const ids = data.proposed.map((p: any) => p.index);
      batches.push(ids);
      assert.deepEqual(data.requiredIndices, ids);
      const reviews = data.proposed
        .map((p: any) => ({
          index: p.index,
          supported: p.index !== 5 || p.text === "修订内容",
          reason: "缺少理由的依据",
        }))
        .reverse();
      if (!revisions)
        reviews.push(
          ...facts.map((index) => ({ index, supported: true, reason: "fact" })),
        );
      value = { reviews };
    } else if (data.minutesTask === "revise") {
      revisions++;
      assert.equal(data.issue.index, 5);
      assert.equal(data.issue.reason, "缺少理由的依据");
      assert.deepEqual(
        data.proposed.facts.map((f: any) => f.index),
        [4],
      );
      value = { text: "修订内容" };
    } else {
      if (data.minutesTask === "coverage") coverage++;
      return minutesFixture(data)!;
    }
    return { value, raw: JSON.stringify(value) };
  };
  const job = service.start(meeting.id, "synthesize");
  await idle(service);
  const saved = store.get<Job>("jobs", job.id);
  assert.equal(saved.status, "complete", saved.error ?? undefined);
  assert.equal(drafts, 1);
  assert.equal(revisions, 1);
  assert.equal(coverage, 2);
  assert.deepEqual(batches, [[0, 1, 2, 3, 4, 5], [5]]);
  const result = currentMinutes(store.activeMeeting(meeting.id))!;
  assert.deepEqual(result.content.sections[0].items, [
    ...items.slice(0, 4),
    { text: "修订内容", sourceIndices: [4] },
  ]);
});

test("negative extra fact verdicts require correction and a rejected final edit is never saved", async (t) => {
  const { store, meeting, analysis, service } = fixture();
  t.after(() => store.close());
  analysis.claims.push(
    ...[1, 2].map(() => ({ ...analysis.claims[0], kind: "topic" as const })),
  );
  store.put("meetings", meeting);
  let support = 0,
    revisions = 0;
  service.chat = async (_system, data: any) => {
    let value;
    if (data.minutesTask === "compose") {
      value = draft();
      value.sections[0].items = [{ ...point, sourceIndices: [0, 2] }];
    } else if (data.minutesTask === "support") {
      support++;
      if (support === 2) assert.match(data.validationError, /越界 \[2\]/);
      const reviews = data.proposed.map((p: any) => ({
        index: p.index,
        supported: support === 1 || p.index === 0,
        reason: "check",
      }));
      if (support === 1)
        reviews.push({
          index: 2,
          supported: false,
          reason: "unsupported fact",
        });
      value = { reviews };
    } else if (data.minutesTask === "revise") {
      revisions++;
      value = { text: `仍然没有依据 ${revisions}` };
    } else return minutesFixture(data)!;
    return { value, raw: JSON.stringify(value) };
  };
  const job = service.start(meeting.id, "synthesize");
  await idle(service);
  const failed = store.get<Job>("jobs", job.id);
  assert.equal(failed.status, "failed");
  assert.match(failed.error!, /未通过依据或覆盖核对/);
  assert.equal(support, 5);
  assert.equal(revisions, 3);
  assert.equal(failed.brief, undefined);
  assert.equal(currentMinutes(store.activeMeeting(meeting.id)), undefined);
});

test("invalid reviews report missing, duplicate and unknown IDs and split only the failed batch", async (t) => {
  const { store, meeting, service } = fixture();
  t.after(() => store.close());
  const groups: number[][] = [];
  const feedback: string[] = [];
  let fail = true;
  service.chat = async (_system, data: any) => {
    if (data.minutesTask !== "support") return minutesFixture(data)!;
    const ids = data.proposed.map((p: any) => p.index);
    groups.push(ids);
    if (data.validationError) feedback.push(data.validationError);
    if (ids.length === 1 && (ids[0] === 0 || !fail))
      return minutesFixture(data)!;
    const value = {
      reviews: (ids.length > 1 ? [0, 0, 99] : [0]).map((index) => ({
        index,
        supported: true,
        reason: "test",
      })),
    };
    return { value, raw: JSON.stringify(value) };
  };
  const job = service.start(meeting.id, "synthesize");
  await idle(service);
  const failed = store.get<Job>("jobs", job.id);
  assert.equal(failed.status, "failed");
  assert.match(feedback[0], /遗漏.*\[1\].*重复.*\[0\].*越界.*\[99\]/);
  assert.match(failed.error!, /本批.*\[1\]/);
  assert.deepEqual(groups, [[0, 1], [0, 1], [0], [1], [1], [1]]);
  assert.equal(currentMinutes(store.activeMeeting(meeting.id)), undefined);
  fail = false;
  groups.length = 0;
  service.retry(job.id);
  await idle(service);
  assert.equal(store.get<Job>("jobs", job.id).status, "complete");
  assert.deepEqual(groups, [[0, 1], [0, 1], [1]]);
});

test("malformed coverage responses receive an explicit correction before minutes can be saved", async (t) => {
  for (const invalid of [{}, [], { missing: null }, { missing: [{}] }]) {
    await t.test(JSON.stringify(invalid), async () => {
      const { store, meeting, service } = fixture();
      let coverageCalls = 0;
      service.chat = async (_system, data: any) => {
        if (data.minutesTask !== "coverage") return minutesFixture(data)!;
        coverageCalls++;
        if (coverageCalls === 1)
          return { value: invalid, raw: JSON.stringify(invalid) };
        assert.equal(data.invalidOutput, JSON.stringify(invalid));
        assert.match(data.validationError, /全场内容覆盖检查返回格式错误/);
        assert.ok(data.validationError.includes('{"missing":[]}'));
        return { value: { missing: [] }, raw: '{"missing":[]}' };
      };
      try {
        const job = service.start(meeting.id, "synthesize");
        await idle(service);
        assert.equal(store.get<Job>("jobs", job.id).status, "complete");
        assert.equal(coverageCalls, 2);
        const minutes = store.get<Meeting>("meetings", meeting.id).analyses[0]
          .minutes![0];
        const audit = JSON.parse(
          store.db
            .prepare("SELECT value FROM meta WHERE key=?")
            .get(minutes.auditIds.at(-1)!)!.value as string,
        );
        assert.equal(audit.attempts[0].raw, JSON.stringify(invalid));
        assert.ok(audit.attempts[0].error);
        assert.equal(audit.attempts[1].error, null);
      } finally {
        store.close();
      }
    });
  }
});

test("repeated empty coverage objects fail safely and retry reuses completed minutes steps", async () => {
  const { store, meeting, service } = fixture();
  const before = JSON.stringify(meeting);
  const calls = { agenda: 0, compose: 0, support: 0, coverage: 0 };
  let fail = true;
  service.chat = async (_system, data: any) => {
    calls[data.minutesTask as keyof typeof calls]++;
    if (data.minutesTask === "coverage" && fail)
      return { value: {}, raw: "{}" };
    return minutesFixture(data)!;
  };
  try {
    const job = service.start(meeting.id, "synthesize");
    await idle(service);
    const failed = store.get<Job>("jobs", job.id);
    assert.equal(failed.status, "failed");
    assert.equal(failed.step, "检查全场内容覆盖 1/1");
    assert.match(failed.error!, /全场内容覆盖检查返回格式错误/);
    assert.ok(failed.error!.includes('{"missing":[]}'));
    assert.equal(JSON.stringify(store.get("meetings", meeting.id)), before);
    assert.deepEqual(calls, { agenda: 1, compose: 1, support: 1, coverage: 3 });
    fail = false;
    service.retry(job.id);
    await idle(service);
    assert.equal(store.get<Job>("jobs", job.id).status, "complete");
    assert.deepEqual(calls, { agenda: 1, compose: 1, support: 1, coverage: 4 });
    assert.equal(
      store.get<Meeting>("meetings", meeting.id).analyses[0].minutes!.length,
      1,
    );
  } finally {
    store.close();
  }
});

test("semantic and whole-meeting coverage failures trigger regeneration and are not cached forever", async () => {
  const { store, meeting, service } = fixture();
  let compose = 0,
    revisions = 0,
    reject = true;
  service.chat = async (_system, data: any) => {
    if (["agenda", "reconcile"].includes(data.minutesTask))
      return minutesFixture(data)!;
    let value;
    if (data.minutesTask === "compose") {
      compose++;
      value = draft();
    } else if (data.minutesTask === "support")
      value = {
        reviews: data.proposed.map((p: any) => ({
          index: p.index,
          supported: true,
          reason: "evidence",
        })),
      };
    else if (data.minutesTask === "revise") {
      assert.match(data.issue.reason, /important qualification/);
      value = { text: `待补充限定条件 ${++revisions}` };
    } else
      value = {
        missing: reject
          ? [{ sourceIndex: 0, reason: "important qualification omitted" }]
          : [],
      };
    return { value, raw: JSON.stringify(value) };
  };
  try {
    const job = service.start(meeting.id, "synthesize");
    await idle(service);
    assert.equal(compose, 1);
    assert.equal(revisions, 3);
    assert.equal(store.get<Job>("jobs", job.id).status, "failed");
    assert.equal(
      store.get<Meeting>("meetings", meeting.id).analyses[0].minutes,
      undefined,
    );
    reject = false;
    service.retry(job.id);
    await idle(service);
    assert.equal(compose, 2);
    assert.equal(store.get<Job>("jobs", job.id).status, "complete");
  } finally {
    store.close();
  }
});

test("a dated action cannot set a deadline for unrelated tasks in the overview or body", () => {
  const { store, meeting, analysis } = fixture();
  try {
    analysis.claims.push(
      { ...analysis.claims[0], text: "答复是否可行", due: "明晚" },
      { ...analysis.claims[0], text: "再次沟通", due: "明天" },
    );
    const items = analysis.claims.map((c, i) => ({
      text: c.text,
      sourceIndices: [i],
    }));
    const merged = { text: "明晚答复接口验证是否可行", sourceIndices: [0, 1] };
    const check = (overview: typeof items, body: typeof items) =>
      organizeMinutes(
        { overview, sections: [{ title: "待办", items: body, children: [] }] },
        analysis,
        meeting,
        "project-progress",
        language,
      );
    assert.throws(() => check([merged], items), /期限不同/);
    assert.throws(() => check([point], [merged, items[2]]), /期限不同/);
    const pair = { text: "再沟通并答复", sourceIndices: [1, 2] };
    assert.throws(() => check([point], [items[0], pair]), /期限不同/);
    assert.doesNotThrow(() => check([point], items));
    analysis.claims[2].due = "明晚";
    assert.doesNotThrow(() => check([point], [items[0], pair]));
  } finally {
    store.close();
  }
});

test("an unsupported overview is rebuilt from independent body points and rechecked with full coverage", async () => {
  const { store, meeting, analysis, service } = fixture();
  analysis.claims.push(
    { ...analysis.claims[0], kind: "topic", text: "讨论接口兼容性。" },
    { ...analysis.claims[0], kind: "decision", text: "确定保留旧接口。" },
  );
  store.put("meetings", meeting);
  const approved = analysis.claims.map((claim, i) => ({
    text: claim.text,
    sourceIndices: [i],
  }));
  const sections = [{ title: "内容", items: approved, children: [] }];
  const calls: string[] = [];
  let first = true;
  service.chat = async (_system, data: any) => {
    calls.push(data.minutesTask);
    if (data.minutesTask === "agenda") return minutesFixture(data)!;
    let value;
    if (data.minutesTask === "compose")
      value = {
        overview: [{ text: "下周完成全部改造。", sourceIndices: [0, 1, 2] }],
        sections,
      };
    else if (data.minutesTask === "support") {
      if (!first) {
        assert.deepEqual(
          data.proposed.map((p: any) => p.text),
          approved.slice(1).map((p) => p.text),
        );
        assert.deepEqual(
          data.proposed.map((p: any) => p.facts.map((f: any) => f.index)),
          [[1], [2]],
        );
        for (const p of data.proposed) {
          assert.deepEqual(p.headings, []);
          assert.equal(p.facts[0].evidence[0].quote, meeting.segments[0].text);
        }
      }
      value = {
        reviews: data.proposed.map((p: any) => ({
          index: p.index,
          supported: !first || p.index !== 0,
          reason: "scope",
        })),
      };
      first = false;
    } else {
      assert.deepEqual(data.minutes.sections, sections);
      assert.equal(data.facts.length, 3);
      value = { missing: [] };
    }
    return { value, raw: JSON.stringify(value) };
  };
  try {
    const job = service.start(meeting.id, "synthesize");
    await idle(service);
    assert.equal(store.get<Job>("jobs", job.id).status, "complete");
    assert.deepEqual(calls, [
      "agenda",
      "compose",
      "support",
      "coverage",
      "support",
      "coverage",
    ]);
    const result = currentMinutes(store.get<Meeting>("meetings", meeting.id))!;
    assert.deepEqual(result.content, { overview: approved.slice(1), sections });
    assert.equal(result.auditIds.length, 6);
  } finally {
    store.close();
  }
});

test("weekly overview rewriting rejects repeated wording before review and preserves the approved entries", async () => {
  const { store, meeting, service } = fixture();
  store.configure("meetings", meeting.id, {
    ...contextOf(meeting.context),
    templateId: "weekly",
  });
  let rewrites = 0,
    reviews = 0;
  const corrected = { text: "本次讨论涉及接口验证。", sourceIndices: [0] };
  service.chat = async (_system, data: any) => {
    if (data.minutesTask === "compose") {
      const initial = minutesFixture(data)!;
      const value = { ...initial.value, overview: [point] };
      return { value, raw: JSON.stringify(value) };
    }
    if (data.minutesTask === "overview") {
      rewrites++;
      if (rewrites === 2) assert.match(data.validationError, /总览重复/);
      const value = {
        overview: [
          rewrites === 1
            ? { ...point, text: "讨论了 接口验证，后续需要开展验证。" }
            : corrected,
        ],
      };
      return { value, raw: JSON.stringify(value) };
    }
    if (data.minutesTask === "support") {
      reviews++;
      const value = {
        reviews: data.proposed.map((p: any) => ({
          index: p.index,
          supported: p.text !== point.text,
          reason: "scope",
        })),
      };
      return { value, raw: JSON.stringify(value) };
    }
    return minutesFixture(data)!;
  };
  try {
    const job = service.start(meeting.id, "synthesize");
    await idle(service);
    assert.equal(store.get<Job>("jobs", job.id).status, "complete");
    assert.equal(rewrites, 2);
    assert.equal(reviews, 2);
    const result = currentMinutes(store.get<Meeting>("meetings", meeting.id))!;
    assert.deepEqual(result.content.overview, [corrected]);
    assert.equal(result.content.sections[0].title, "speaker-1");
    assert.equal(
      result.content.sections[0].children[0].items[0].text,
      "验证接口",
    );
  } finally {
    store.close();
  }
});

for (const complete of [true, false])
  test(`a checked opening overview can stand alone only after coverage is rechecked: ${complete}`, async (t) => {
    const { store, meeting, service } = fixture();
    t.after(() => store.close());
    let checks = 0;
    const opening = { text: "会议讨论接口验证安排。", sourceIndices: [0] };
    service.chat = async (_s, d: any) => {
      let value;
      if (d.minutesTask === "compose")
        value = {
          ...draft(),
          overview: [opening, { ...point, text: "不可靠的结论" }],
        };
      else if (d.minutesTask === "support")
        value = {
          reviews: d.proposed.map((p: any) => ({
            index: p.index,
            supported: p.text === opening.text || p.text === point.text,
            reason: "不支持",
          })),
        };
      else if (d.minutesTask === "coverage") {
        checks++;
        if (checks === 2) assert.deepEqual(d.minutes.overview, [opening]);
        value = {
          missing:
            checks > 1 && !complete
              ? [{ sourceIndex: 0, reason: "仍缺少关键限定" }]
              : [],
        };
      } else if (d.minutesTask === "revise") value = { text: "修订后仍不可靠" };
      else return minutesFixture(d)!;
      return { value, raw: JSON.stringify(value) };
    };
    const j = service.start(meeting.id, "synthesize");
    await idle(service);
    const done = store.get<Job>("jobs", j.id);
    assert.ok(checks >= 2);
    assert.equal(
      done.status,
      complete ? "complete" : "failed",
      done.error ?? "",
    );
    assert.deepEqual(
      currentMinutes(store.activeMeeting(meeting.id))?.content,
      complete ? { ...draft(), overview: [opening] } : undefined,
    );
  });

test("repeated overview rejections never save the approved body as complete minutes", async () => {
  const { store, meeting, service } = fixture();
  let edits = 0;
  service.chat = async (_system, data: any) => {
    let value;
    if (data.minutesTask === "overview") {
      assert.equal(data.sources[0].evidence[0].quote, meeting.segments[0].text);
      value = { overview: [{ ...point, text: "revision " + ++edits }] };
    } else if (data.minutesTask === "support") {
      value = {
        reviews: data.proposed.map((p: any) => ({
          index: p.index,
          supported: p.index !== 0,
          reason: "scope",
        })),
      };
    } else return minutesFixture(data)!;
    return { value, raw: JSON.stringify(value) };
  };
  try {
    const job = service.start(meeting.id, "synthesize");
    await idle(service);
    const failed = store.get<Job>("jobs", job.id);
    assert.equal(edits, 2);
    assert.equal(failed.status, "failed");
    assert.match(failed.error!, /详细分析已保留/);
    assert.deepEqual(store.get("meetings", meeting.id), meeting);
  } finally {
    store.close();
  }
});

for (const passes of [true, false])
  test(`a late supplement gets one last evidence repair, accepted=${passes}`, async (t) => {
    const { store, meeting, analysis, service } = fixture();
    t.after(() => store.close());
    for (let i = 1; i <= 3; i++)
      analysis.claims.push({
        ...analysis.claims[0],
        kind: "topic",
        text: `主题${i}`,
      });
    store.put("meetings", meeting);
    let coverage = 0,
      edits = 0;
    const reviews: number[][] = [];
    service.chat = async (_s, data: any) => {
      let value;
      if (data.minutesTask === "agenda")
        value = {
          topics: data.facts.map((f: any) => ({
            kind: "topic",
            text: f.text,
            sourceIndices: [f.index],
          })),
          detailIndices: [],
        };
      else if (data.minutesTask === "compose") value = draft();
      else if (data.minutesTask === "support") {
        reviews.push(data.requiredIndices);
        value = {
          reviews: data.proposed.map((p: any) => ({
            index: p.index,
            supported: p.index !== 4 || (passes && p.text === "仅保留主题"),
            reason: "引文没有页数",
          })),
        };
      } else if (data.minutesTask === "coverage") {
        coverage++;
        const pending = [1, 2, 3].filter((id) => id >= coverage);
        for (const id of pending)
          assert.ok(data.facts.some((f: any) => f.index === id));
        value = {
          missing: pending.map((sourceIndex) => ({
            sourceIndex,
            reason: "遗漏主题",
          })),
        };
      } else if (data.minutesTask === "supplement")
        value = {
          addition:
            data.fact.index === coverage
              ? { sectionIndex: 0, text: `补充主题${data.fact.index}` }
              : null,
        };
      else if (data.minutesTask === "revise") {
        assert.equal(data.issue.index, 4);
        assert.equal(data.minimal, true);
        edits++;
        value = { text: "仅保留主题" };
      } else return minutesFixture(data)!;
      return { value, raw: JSON.stringify(value) };
    };
    const j = service.start(meeting.id, "synthesize");
    await idle(service);
    const saved = store.get<Job>("jobs", j.id);
    assert.equal(edits, 1);
    assert.equal(coverage, 5);
    assert.deepEqual(reviews, [[0, 1], [2], [3], [4], [4]]);
    assert.equal(saved.status, passes ? "complete" : "failed");
    const result = currentMinutes(store.activeMeeting(meeting.id));
    if (passes) {
      assert.equal(saved.brief, undefined);
      assert.equal(
        result?.content.sections[0].items.at(-1)?.text,
        "仅保留主题",
      );
    } else {
      assert.equal(result, undefined);
      assert.deepEqual(saved.brief?.rejectedSources, [3]);
      assert.deepEqual(
        saved.brief?.items.map((p) => p.point.sourceIndices),
        [[0], [1], [2]],
      );
    }
  });

test("one uncited missing fact patches only the affected section, rechecks the addition and audits full coverage", async (t) => {
  const { store, meeting, analysis, service } = fixture();
  t.after(() => store.close());
  analysis.claims.push({
    ...analysis.claims[0],
    kind: "topic",
    text: "额外议题",
  });
  store.put("meetings", meeting);
  let compositions = 0,
    coverage = 0,
    patches = 0;
  const reviews: number[][] = [];
  service.chat = async (_system, data: any) => {
    let value;
    if (data.minutesTask === "compose") {
      compositions++;
      value = draft();
    } else if (data.minutesTask === "support") {
      reviews.push(data.proposed.map((p: any) => p.index));
      return minutesFixture(data)!;
    } else if (data.minutesTask === "coverage") {
      coverage++;
      if (coverage === 2)
        assert.equal(data.minutes.sections[0].items.length, 2);
      value = {
        missing:
          coverage === 1 ? [{ sourceIndex: 1, reason: "missing topic" }] : [],
      };
    } else if (data.minutesTask === "supplement") {
      patches++;
      assert.equal(data.fact.index, 1);
      value = { addition: { sectionIndex: 0, text: "补充要点" } };
    } else return minutesFixture(data)!;
    return { value, raw: JSON.stringify(value) };
  };
  const j = service.start(meeting.id, "synthesize");
  await idle(service);
  const done = store.get<Job>("jobs", j.id);
  assert.equal(done.status, "complete", done.error ?? "");
  assert.equal(compositions, 1);
  assert.equal(patches, 1);
  assert.equal(coverage, 2);
  assert.deepEqual(reviews, [[0, 1], [2]]);
  const content = store.activeMeeting(meeting.id).analyses[0].minutes![0]
    .content;
  assert.deepEqual(content.overview, draft().overview);
  assert.deepEqual(content.sections[0].items, [
    point,
    { text: "补充要点", sourceIndices: [1] },
  ]);
});

test("an unsupported supplement is repaired in place with evidence and coverage rechecked", async (t) => {
  const { store, meeting, analysis, service } = fixture();
  t.after(() => store.close());
  analysis.claims.push({
    ...analysis.claims[0],
    kind: "topic",
    text: "额外议题",
  });
  store.put("meetings", meeting);
  let compositions = 0,
    coverage = 0;
  const reviews: number[][] = [];
  service.chat = async (_system, data: any) => {
    let value;
    if (data.minutesTask === "compose") {
      value = draft();
      compositions++;
    } else if (data.minutesTask === "revise") {
      assert.equal(data.proposed.text, "无依据补充");
      value = { text: "修订要点" };
    } else if (data.minutesTask === "support") {
      reviews.push(data.proposed.map((p: any) => p.index));
      value = {
        reviews: data.proposed.map((p: any) => ({
          index: p.index,
          supported: p.text !== "无依据补充",
          reason: "evidence",
        })),
      };
    } else if (data.minutesTask === "coverage") {
      value = {
        missing:
          ++coverage === 1 ? [{ sourceIndex: 1, reason: "missing topic" }] : [],
      };
    } else if (data.minutesTask === "supplement") {
      value = { addition: { sectionIndex: 0, text: "无依据补充" } };
    } else return minutesFixture(data)!;
    return { value, raw: JSON.stringify(value) };
  };
  const job = service.start(meeting.id, "synthesize");
  await idle(service);
  const done = store.get<Job>("jobs", job.id);
  assert.equal(done.status, "complete", done.error ?? "");
  assert.equal(compositions, 1);
  assert.equal(coverage, 3);
  assert.deepEqual(reviews, [[0, 1], [2], [2]]);
  const content = store.activeMeeting(meeting.id).analyses[0].minutes![0]
    .content;
  assert.deepEqual(content.sections[0].items, [
    point,
    { text: "修订要点", sourceIndices: [1] },
  ]);
});

test("a topic cannot be patched into decisions and a full revision can add another heading", async (t) => {
  const { store, meeting, analysis, service } = fixture();
  t.after(() => store.close());
  analysis.claims[0].kind = "decision";
  analysis.claims.push({
    ...analysis.claims[0],
    kind: "topic",
    text: "额外议题",
  });
  store.put("meetings", meeting);
  let compositions = 0,
    patches = 0;
  service.chat = async (_system, data: any) => {
    let value;
    if (data.minutesTask === "compose") {
      value = draft();
      value.sections[0].title = "决策";
      if (++compositions === 2)
        value.sections.push({
          title: "讨论",
          items: [{ text: "额外议题", sourceIndices: [1] }],
          children: [],
        });
    } else if (data.minutesTask === "supplement") {
      patches++;
      value = { addition: { sectionIndex: 0, text: "额外议题" } };
    } else if (
      data.minutesTask === "coverage" &&
      data.minutes.sections.length === 1
    ) {
      value = { missing: [{ sourceIndex: 1, reason: "missing topic" }] };
    } else return minutesFixture(data)!;
    return { value, raw: JSON.stringify(value) };
  };
  const job = service.start(meeting.id, "synthesize");
  await idle(service);
  const done = store.get<Job>("jobs", job.id);
  assert.equal(done.status, "complete", done.error ?? "");
  assert.equal(patches, 1);
  assert.equal(compositions, 2);
  const sections = store.activeMeeting(meeting.id).analyses[0].minutes![0]
    .content.sections;
  assert.deepEqual(sections[0].items, [point]);
  assert.deepEqual(sections[1].items, [
    { text: "额外议题", sourceIndices: [1] },
  ]);
});

test("a missing qualification after overview repair rechecks all points citing the disputed source", async () => {
  const { store, meeting, service } = fixture();
  let compositions = 0,
    coverage = 0;
  const reviewSizes: number[] = [];
  service.chat = async (_system, data: any) => {
    let value;
    if (data.minutesTask === "compose") {
      compositions++;
      value = {
        ...draft(),
        overview: [{ ...point, text: "draft " + compositions }],
      };
    } else if (data.minutesTask === "revise") {
      assert.equal(data.proposed.index, 1);
      assert.equal(data.proposed.facts[0].index, 0);
      assert.equal(data.issue.reason, "missing qualification");
      value = { text: "补齐限定条件" };
    } else if (data.minutesTask === "overview")
      value = { overview: [{ ...point, text: "revision" }] };
    else if (data.minutesTask === "support") {
      reviewSizes.push(data.proposed.length);
      value = {
        reviews: data.proposed.map((p: any) => ({
          index: p.index,
          supported: p.text !== "draft 1",
          reason: "scope",
        })),
      };
    } else if (data.minutesTask === "coverage") {
      coverage++;
      value = {
        missing:
          coverage === 2
            ? [{ sourceIndex: 0, reason: "missing qualification" }]
            : [],
      };
    } else return minutesFixture(data)!;
    return { value, raw: JSON.stringify(value) };
  };
  try {
    const job = service.start(meeting.id, "synthesize");
    await idle(service);
    assert.equal(store.get<Job>("jobs", job.id).status, "complete");
    assert.deepEqual(reviewSizes, [2, 1, 2]);
    assert.equal(compositions, 1);
    assert.equal(coverage, 3);
  } finally {
    store.close();
  }
});

test("minutes export, source links and backup retain selected history without changing subtitles", async () => {
  const { root, store, meeting, analysis, service } = fixture();
  service.chat = async (_system, data: any) => {
    if (data.minutesTask === "agenda") return minutesFixture(data)!;
    const value =
      data.minutesTask === "compose"
        ? draft()
        : data.minutesTask === "support"
          ? {
              reviews: data.proposed.map((p: any) => ({
                index: p.index,
                supported: true,
                reason: "evidence",
              })),
            }
          : { missing: [] };
    return { value, raw: JSON.stringify(value) };
  };
  try {
    service.start(meeting.id, "synthesize");
    await idle(service);
    const m = store.get<Meeting>("meetings", meeting.id),
      s = m.analyses[0].minutes![0];
    const short = markdown(m, analysis.id, "frames", {
      minutesId: s.id,
      scope: "minutes",
    });
    assert.ok(short.includes(point.text));
    assert.ok(!short.includes('<a id="s-'));
    assert.ok(!short.includes("#claim-"));
    const full = markdown(m, analysis.id, "frames", {
      minutesId: s.id,
      scope: "full",
    });
    assert.match(full, /\(#claim-0\)/);
    assert.match(full, /id="claim-0"/);
    assert.equal(subtitle(m), subtitle(meeting));
    assert.throws(
      () => markdown(m, analysis.id, "frames", { minutesId: randomUUID() }),
      /版本不存在/,
    );
    const file = join(root, "backup.tar.gz");
    await backup(store, root, file);
    const staging = await stageRestore(file, root);
    const restored = new Store(join(staging, "library.sqlite"));
    assert.deepEqual(
      restored.get<Meeting>("meetings", m.id).analyses[0].minutes,
      m.analyses[0].minutes,
    );
    restored.close();
  } finally {
    store.close();
  }
});

test("desktop-style full analysis automatically starts an independent synthesis job", async () => {
  const { store, meeting, service } = fixture();
  service.chat = async (_system, data: any) => {
    if (data.minutesTask === "agenda") return minutesFixture(data)!;
    const languageResult = languageFixture(data);
    if (languageResult) return languageResult;
    const value =
      data.minutesTask === "compose"
        ? draft()
        : data.minutesTask === "support"
          ? {
              reviews: data.proposed.map((p: any) => ({
                index: p.index,
                supported: true,
                reason: "evidence",
              })),
            }
          : data.minutesTask === "coverage"
            ? { missing: [] }
            : data.sections
              ? { supported: true }
              : data.claims
                ? {
                    sections: [
                      { title: "后续待办", claimIndices: [0], children: [] },
                    ],
                  }
                : data.proposedClaims
                  ? {
                      reviews: [
                        { index: 0, supported: true, reason: "evidence" },
                      ],
                    }
                  : { claims: meeting.analyses[0].claims };
    return { value, raw: JSON.stringify(value) };
  };
  try {
    const job = service.start(meeting.id, "analyze", false, undefined, true);
    await idle(service);
    assert.equal(store.get<Job>("jobs", job.id).status, "complete");
    const jobs = store.all<Job>("jobs");
    assert.equal(jobs.filter((j) => j.kind === "synthesize").length, 1);
    assert.equal(jobs.find((j) => j.kind === "synthesize")!.status, "complete");
    assert.ok(
      store.get<Meeting>("meetings", meeting.id).analyses.at(-1)!.minutes
        ?.length,
    );
  } finally {
    store.close();
  }
});

test("large meetings reduce bounded batches and coverage reviews visit the full original source", async () => {
  const { store, meeting, analysis, service, config } = fixture();
  config.contextBudget = 22000;
  analysis.claims = Array.from({ length: 36 }, (_, i) => ({
    ...analysis.claims[0],
    kind: "summary",
    text: `Topic ${i}: ${"Observed technical detail. ".repeat(60)}`,
  }));
  store.put("meetings", meeting);
  const seen: number[] = [];
  let outline = 0;
  service.chat = async (_system, data: any) => {
    if (data.minutesTask === "agenda") return minutesFixture(data)!;
    assert.ok(
      Buffer.byteLength(JSON.stringify(data)) < config.contextBudget - 4096,
    );
    if (data.minutesTask === "priorities") return minutesFixture(data)!;
    let value;
    if (data.minutesTask === "outline") {
      assert.equal(data.validationError, undefined);
      outline++;
      value = {
        notes: [
          {
            text:
              outline === 1
                ? "X".repeat(1327)
                : "Combined synthetic technical topics",
            sourceIndices: data.allowedIndices,
          },
        ],
      };
    } else if (data.minutesTask === "compose") value = draft();
    else if (data.minutesTask === "support")
      value = {
        reviews: data.proposed.map((p: any) => ({
          index: p.index,
          supported: true,
          reason: "evidence",
        })),
      };
    else {
      seen.push(...data.facts.map((f: any) => f.index));
      value = { missing: [] };
    }
    return { value, raw: JSON.stringify(value) };
  };
  try {
    const job = service.start(meeting.id, "synthesize");
    await idle(service);
    assert.equal(store.get<Job>("jobs", job.id).status, "complete");
    assert.ok(outline > 1);
    assert.deepEqual(
      seen,
      Array.from({ length: 36 }, (_, i) => i),
    );
    assert.equal(
      minutesPoints(
        store.get<Meeting>("meetings", meeting.id).analyses[0].minutes![0]
          .content,
      ).length,
      2,
    );
  } finally {
    store.close();
  }
});

test("cancelling synthesis never persists a late model response", async () => {
  const { store, meeting, analysis, service } = fixture();
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  let composing = false;
  service.chat = async (_system, data: any) => {
    if (data.minutesTask === "agenda") return minutesFixture(data)!;
    composing = true;
    await gate;
    return { value: draft(), raw: JSON.stringify(draft()) };
  };
  try {
    const job = service.start(meeting.id, "synthesize");
    while (!composing) await new Promise((r) => setTimeout(r, 5));
    await service.cancel(job.id);
    release();
    await idle(service);
    assert.equal(store.get<Job>("jobs", job.id).status, "cancelled");
    assert.deepEqual(
      store.get<Meeting>("meetings", meeting.id).analyses[0],
      analysis,
    );
  } finally {
    release();
    store.close();
  }
});
