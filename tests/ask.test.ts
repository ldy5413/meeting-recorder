import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Store } from "../electron/store";
import { Services } from "../electron/services";
import type {
  Answer,
  Segment,
  MeetingMinutes,
  RecordItem,
} from "../shared/types";
import { reportLabels } from "../shared/language";

function fixture(t: TestContext, budget = 232768) {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const project = store.createProject("测试项目");
  const service = new Services(
    store,
    "",
    () => ({
      baseUrl: "http://localhost",
      asrUrl: "http://localhost",
      model: "fixture",
      consent: true,
      contextBudget: budget,
    }),
    () => "",
  );
  const add = (day: number, texts: string[]) => {
    const m = store.createMeeting(
      "测试周会",
      project.id,
      `2026-12-${String(day).padStart(2, "0")}T09:00:00.000Z`,
    );
    return store.saveTranscript(
      m.id,
      0,
      texts.map((text, i) => ({
        id: randomUUID(),
        speaker: "SPEAKER_00",
        start: i * 8,
        end: i * 8 + 8,
        text,
      })),
      {},
    );
  };
  const reads: Segment[][] = [];
  let calls = 0;
  service.chat = async (_, data: any) => {
    calls++;
    let value;
    if (data.languageTask) value = { locale: "zh-CN", noEvidence: "资料不足" };
    else if (data.segments) {
      reads.push(data.segments);
      const s = data.segments[0];
      value = {
        text: "已核对",
        evidence: [{ segmentId: s.id, quote: s.text.slice(0, 12) }],
      };
    } else value = data.chronologicalSummaries[0];
    return { raw: JSON.stringify(value), value };
  };
  return { store, project, service, add, reads, calls: () => calls };
}

test("five meetings: topic progress and factual questions only send relevant speech once", async (t) => {
  const f = fixture(t);
  const noise = [
    "今天我们先过一下测试报告，稍后请大家确认一下。",
    "下次评审定在周三，文档还需要补充两组样例。",
    "这一项已经处理完毕，接下来要核对统计数据。",
    "目前各小组都按原计划推进，具体安排会后同步。",
  ];
  for (let day = 1; day <= 5; day++)
    f.add(
      day,
      Array.from({ length: 300 }, (_, i) =>
        i % 60
          ? noise[i % 4]
          : "Orion 接口决定在周四上线，上线之前需要完成最后一轮验证。",
      ),
    );
  for (const question of ["Orion 有什么进展？", "Orion 什么时候上线？"]) {
    const before = f.calls();
    await f.service.ask(question, f.project.id, null, "", "");
    assert.equal(f.calls() - before, 1);
    const sent = f.reads.at(-1)!;
    assert.equal(sent.length, 25);
    assert.ok(sent.every((s) => s.text.startsWith("Orion")));
  }
  await f.service.ask("电池热管理", f.project.id, null, "", "");
  assert.equal(f.calls(), 2);
});

test("progress keeps early and late sources even when one meeting dominates", async (t) => {
  const f = fixture(t);
  const early = f.add(1, ["电池热管理方案先用风冷。"]);
  f.add(2, Array(300).fill("电池热管理还在测试。"));
  const late = f.add(3, ["电池热管理方案改为液冷。"]);
  const answer = await f.service.ask(
    "电池热管理有什么变化？",
    f.project.id,
    null,
    "",
    "",
  );
  const sent = f.reads.flat();
  assert.equal(sent.length, 64);
  assert.equal(sent[0].id, early.segments[0].id);
  assert.equal(sent.at(-1)?.id, late.segments[0].id);
  assert.match(answer.coverage, /302/);
});

test("Chinese names survive segmentation and rare subjects outrank common terms", async (t) => {
  const f = fixture(t);
  const texts = Array(150).fill("方案已经上线");
  texts[55] = "王工负责 Orion";
  const m = f.add(1, texts);
  assert.equal(
    f.store.search("王工有什么进展？", null, m.id, "", "").length,
    1,
  );
  await f.service.ask("Orion 方案什么时候上线？", null, m.id, "", "");
  assert.equal(f.reads[0].length, 32);
  assert.ok(f.reads[0].some((s) => s.id === m.segments[55].id));
  for (const question of ["这次会议主要讲了什么？", "有哪些问题？"]) {
    await f.service.ask(question, null, m.id, "", "");
    const sent = f.reads.at(-1)!;
    assert.equal(sent.length, 32);
    assert.equal(sent[0].start, 0);
    assert.equal(sent.at(-1)?.id, m.segments.at(-1)?.id);
  }
  assert.equal(f.calls(), 3);
});

test("minutes, claims and project history only locate valid current quotes", async (t) => {
  const f = fixture(t);
  const m = f.add(1, ["先在周四部署。", "部署时间定为周五。"]);
  const id = randomUUID();
  const minutes: MeetingMinutes = {
    id: randomUUID(),
    analysisId: id,
    jobId: randomUUID(),
    created: m.created,
    language: {
      requested: "auto",
      locale: "zh-CN",
      labels: reportLabels["zh-CN"],
    },
    template: { id: "test", name: "test", requirements: "" },
    additionalRequirements: "",
    auditIds: [],
    content: {
      overview: [{ text: "Orion 总览", sourceIndices: [0] }],
      sections: [],
    },
  };
  const [first, last] = m.segments.map((s) => [
    { segmentId: s.id, quote: s.text },
  ]);
  m.analyses.push({
    id,
    created: m.created,
    version: m.version,
    editedNotes: null,
    minutes: [minutes],
    claims: [
      {
        kind: "decision",
        text: "引擎选型",
        evidence: first,
        owner: null,
        due: null,
        targetId: null,
        change: "new",
      },
    ],
  });
  f.store.put("meetings", m);
  const record: RecordItem = {
    id: randomUUID(),
    projectId: f.project.id,
    meetingId: m.id,
    kind: "decision",
    status: "open",
    text: "最终部署",
    evidence: last,
    version: 1,
    owner: null,
    due: null,
    history: [
      {
        meetingId: m.id,
        at: m.created,
        change: "new",
        text: "原定计划",
        evidence: first,
      },
    ],
  };
  f.store.put("records", record);
  for (const q of ["Orion", "引擎选型", "原定计划"]) {
    await f.service.ask(q, f.project.id, null, "", "");
    const sent = f.reads.at(-1)!;
    assert.deepEqual(
      sent.map((s) => s.id),
      [first[0].segmentId],
    );
    assert.doesNotMatch(JSON.stringify(sent), /Orion|引擎选型|原定计划/);
  }
  assert.equal(f.store.search("Orion", null, m.id, "2099-01-01", "").length, 0);
  f.store.saveTranscript(
    m.id,
    m.version,
    m.segments.map((s) => ({ ...s, text: "新版本。" })),
    {},
  );
  for (const q of ["Orion", "引擎选型", "原定计划"])
    assert.equal(f.store.search(q, null, m.id, "", "").length, 0);
});

test("unverified streamed quotes stay hidden, and invalid answers retry once", async (t) => {
  const f = fixture(t);
  const m = f.add(1, ["确定周四上线。"]);
  let attempts = 0;
  const previews: string[] = [];
  f.service.chat = async (_, data: any, _signal, _images, options) => {
    const quote = ++attempts === 1 ? "周五上线" : "周四上线";
    const value = {
      evidence: [{ segmentId: data.segments[0].id, quote }],
      text: quote,
    };
    const raw = JSON.stringify(value);
    options?.answerStream?.(raw.slice(0, -2));
    return { raw, value };
  };
  const result = await f.service.ask("上线", null, m.id, "", "", {
    progress: (p) => {
      if (p.preview) previews.push(p.preview);
    },
  });
  assert.deepEqual(previews, ["周四上线"]);
  assert.equal(result.text, "周四上线");
  assert.equal(attempts, 2);
});

test("a merge cannot substitute another quote from the same segment", async (t) => {
  const f = fixture(t, 4096);
  const m = f.add(
    1,
    Array(12).fill(`周四上线，后续安排待定。${"abc".repeat(60)}周五复核`),
  );
  const chat = f.service.chat;
  f.service.chat = async (system, data: any) => {
    if (!data.chronologicalSummaries) return chat(system, data);
    const { segmentId } = data.chronologicalSummaries[0].evidence[0];
    const value = {
      text: "周五复核",
      evidence: [{ segmentId, quote: "周五复核" }],
    };
    return { raw: JSON.stringify(value), value };
  };
  await assert.rejects(
    f.service.ask("总结会议", null, m.id, "", ""),
    /汇总引入了未提供的引用/,
  );
});

test("small budgets bound parallel reads and keep ordered, validated summaries", async (t) => {
  const f = fixture(t, 4096);
  const m = f.add(
    1,
    Array.from({ length: 40 }, (_, i) => `测试资料 ${i} ${"abc".repeat(60)}`),
  );
  let active = 0,
    peak = 0;
  const seen: string[] = [];
  const chat = f.service.chat;
  f.service.chat = async (system, data: any) => {
    if (data.segments) {
      peak = Math.max(peak, ++active);
      await new Promise((resolve) =>
        setTimeout(resolve, data.segments[0].start === 0 ? 10 : 1),
      );
      active--;
    } else if (data.chronologicalSummaries) {
      const ids = data.chronologicalSummaries.map(
        (a: Answer) => a.evidence[0].segmentId,
      );
      seen.push(...ids);
    }
    return chat(system, data);
  };
  const answer = await f.service.ask("总结会议", null, m.id, "", "", {
    full: true,
  });
  assert.equal(peak, 2);
  assert.equal(f.reads.flat().length, 40);
  assert.ok(seen.length > 1);
  assert.equal(answer.evidence[0].segmentId, m.segments[0].id);
});
