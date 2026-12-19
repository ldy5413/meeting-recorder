import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Store } from "../electron/store";
import { ModelOutputError, Services } from "../electron/services";
import { organizeMinutes } from "../electron/minutes";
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

test("extra positive fact reviews preserve a rejected point and its final targeted revision", async (t) => {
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
      if (drafts === 3 && !revisions)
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
  assert.equal(drafts, 3);
  assert.equal(revisions, 1);
  assert.equal(coverage, 4);
  assert.deepEqual(batches, [
    [0, 1, 2, 3, 4, 5],
    [0, 1, 2, 3, 4, 5],
    [0, 1, 2, 3, 4, 5],
    [5],
  ]);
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
      value = { text: "仍然没有依据" };
    } else return minutesFixture(data)!;
    return { value, raw: JSON.stringify(value) };
  };
  const job = service.start(meeting.id, "synthesize");
  await idle(service);
  const failed = store.get<Job>("jobs", job.id);
  assert.equal(failed.status, "failed");
  assert.match(failed.error!, /未通过依据或覆盖核对/);
  assert.equal(support, 5);
  assert.equal(revisions, 1);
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
    reject = true;
  service.chat = async (_system, data: any) => {
    if (data.minutesTask === "agenda") return minutesFixture(data)!;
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
    else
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
    assert.equal(compose, 3);
    assert.equal(store.get<Job>("jobs", job.id).status, "failed");
    assert.equal(
      store.get<Meeting>("meetings", meeting.id).analyses[0].minutes,
      undefined,
    );
    reject = false;
    service.retry(job.id);
    await idle(service);
    assert.equal(compose, 4);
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

test("an unsupported supplement triggers a full revision, support and coverage review", async (t) => {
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
      if (++compositions === 2)
        value.sections[0].items.push({ text: "修订要点", sourceIndices: [1] });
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
  assert.equal(compositions, 2);
  assert.equal(coverage, 3);
  assert.deepEqual(reviews, [[0, 1], [2], [0, 1, 2]]);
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

test("missing coverage after overview repair requires a full draft and body review", async () => {
  const { store, meeting, service } = fixture();
  let compositions = 0,
    coverage = 0;
  const reviewSizes: number[] = [];
  service.chat = async (_system, data: any) => {
    let value;
    if (data.minutesTask === "compose") {
      compositions++;
      if (compositions === 2)
        assert.equal(data.feedback.missingFacts[0].index, 0);
      value = {
        ...draft(),
        overview: [{ ...point, text: "draft " + compositions }],
      };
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
    assert.equal(compositions, 2);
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
    let value;
    if (data.minutesTask === "outline") {
      outline++;
      value = {
        notes: [
          {
            text: "Combined synthetic technical topics",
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
