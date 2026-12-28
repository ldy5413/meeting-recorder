import { reportLabels } from "../shared/language";
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../electron/store";
import { projectMemory, agenda } from "../shared/project-memory";
import type { Claim, Meeting, Project, RecordItem } from "../shared/types";

function setup(t: import("node:test").TestContext) {
  const store = new Store(
    join(mkdtempSync(join(tmpdir(), "memory-")), "library.sqlite"),
  );
  t.after(() => store.close());
  const p = store.createProject("试用");
  let day = 0;
  function add(text: string, change: Claim["change"] = "new", project = p) {
    const m = store.createMeeting(
      text,
      project.id,
      new Date(2026, 11, ++day).toISOString(),
    );
    const records = store.snapshot(m).records;
    const seg = { id: randomUUID(), start: 0, end: 10, text, speaker: "s1" };
    const saved = store.saveTranscript(m.id, 0, [seg], {});
    saved.analyses = [
      {
        id: randomUUID(),
        version: 1,
        created: m.created,
        editedNotes: null,
        recordVersions: Object.fromEntries(
          records.map((r) => [r.id, r.version]),
        ),
        claims: [
          {
            text,
            change,
            kind: "todo",
            targetId: change === "new" ? null : records[0].id,
            owner: null,
            due: null,
            evidence: [{ segmentId: seg.id, quote: text }],
          },
        ],
      },
    ];
    store.put("meetings", saved);
    return saved;
  }
  const view = () =>
    projectMemory(
      {
        meetings: store.meetingViews(),
        records: store.all<RecordItem>("records"),
        projects: store.all<Project>("projects"),
      },
      p.id,
    );
  const accept = (m: Meeting) => store.accept(m.id, m.analyses[0].id, 0);
  return { store, p, add, view, accept };
}

test("a month without approvals: the next snapshot links AI work, completion leaves the agenda", (t) => {
  const { store, add, view, accept } = setup(t);
  const first = add("发送试用名单");
  assert.equal(store.snapshot(first).records.length, 0);
  const id = view()[0].id;
  add("试用名单还在整理", "continue");
  assert.equal(agenda(view()).length, 1);
  const last = add("名单已发", "complete");
  assert.equal(last.analyses[0].claims[0].targetId, id);
  assert.equal(store.all("records").length, 0);
  assert.equal(view().length, 1);
  assert.equal(view()[0].events.length, 3);
  assert.equal(view()[0].status, "complete");
  assert.equal(agenda(view()).length, 0);
  assert.equal(accept(last).status, "complete");
  assert.equal(view().length, 1);
  assert.equal(view()[0].events.length, 3);
  assert.ok(view()[0].verified);
});

test("legacy duplicates merge in meeting order, without mixing projects, stale revisions or deleted sources", (t) => {
  const { store, add, view } = setup(t);
  const first = add("验证 API。");
  const second = add("验证 API");
  add("验证 API", "new", store.createProject("其他"));
  assert.equal(view().length, 1);
  assert.deepEqual(
    view()[0].events.map((e) => e.meetingId),
    [first.id, second.id],
  );
  store.deleteMeeting(second.id);
  assert.equal(view()[0].events.length, 1);
  first.version++;
  store.put("meetings", first);
  assert.deepEqual(view(), []);
  store.restoreMeeting(second.id);
  second.analyses[0].visual = { revision: 99, frames: [] };
  store.put("meetings", second);
  assert.deepEqual(view(), []);
});

test("following and corrections survive refresh and reanalysis, with raw evidence unchanged", (t) => {
  const { store, p, add, view } = setup(t);
  const first = add("核对客护");
  const id = view()[0].id;
  store.editMemory(p.id, id, { follow: true });
  store.editMemory(p.id, id, { correction: "核对客户" });
  first.analyses.push({ ...first.analyses[0], id: randomUUID() });
  store.put("meetings", first);
  const next = add("继续核对客户", "continue");
  const [item] = view();
  assert.equal(item.text, "核对客户");
  assert.equal(item.events[0].evidence[0].quote, "核对客护");
  assert.ok(item.follow);
  assert.equal(store.snapshot(next).records[0].text, "核对客户");
  assert.throws(() =>
    store.editMemory(store.createProject("另一项目").id, id, { follow: true }),
  );
  store.editMemory(p.id, id, { correction: null });
  assert.equal(view()[0].text, "继续核对客户");
});

test("reported completion leaves prep without changing verified status or certifying a correction", (t) => {
  const { p, store, add, view, accept } = setup(t);
  const record = accept(add("发送试用名单"));
  add("已发出", "complete");
  assert.equal(view()[0].status, "complete");
  assert.equal(agenda(view()).length, 0);
  store.editMemory(p.id, record.id, { correction: "客户名单已发出" });
  const m = store.createMeeting("下次", p.id, "2026-12-21T00:00:00Z");
  const [hint] = store.snapshot(m).records;
  assert.equal(hint.verifiedText, "发送试用名单");
  assert.equal(hint.verifiedStatus, "open");
  assert.equal(hint.corrected, true);
  assert.equal(hint.text, "客户名单已发出");
  assert.deepEqual(store.get("records", record.id), record);
});

test("reversed decisions keep verified evidence and deferral only applies to that update", (t) => {
  const { p, store, add, view, accept } = setup(t);
  function decision(text: string, change: "new" | "replace") {
    const m = add(text, change);
    m.analyses[0].claims[0].kind = "decision";
    store.put("meetings", m);
    return m;
  }
  const record = accept(decision("开放试用", "new"));
  decision("取消试用", "replace");
  const [item] = view();
  assert.ok(item.conflict);
  assert.equal(item.display.evidence[0].quote, "开放试用");
  assert.equal(item.latest.evidence[0].quote, "取消试用");
  store.editMemory(p.id, record.id, { dismiss: item.latest.key });
  assert.ok(!view()[0].conflict);
  const later = decision("本月停止试用", "replace");
  assert.ok(view()[0].conflict);
  assert.deepEqual(store.get("records", record.id), record);
  accept(later);
  assert.equal(view()[0].verified?.status, "replaced");
  assert.ok(!view()[0].conflict);
});

test("a repeated task after completion is a fresh thread, and a deleted origin contributes no evidence", (t) => {
  const { store, add, view } = setup(t);
  const first = add("发送周报");
  const sent = add("周报已发", "complete");
  add("发送周报");
  assert.equal(view().length, 2);
  assert.equal(agenda(view()).length, 1);
  store.deleteMeeting(first.id);
  assert.deepEqual(
    view()
      .find((i) => i.status === "complete")
      ?.events.map((e) => e.meetingId),
    [sent.id],
  );
  store.restoreMeeting(first.id);
  assert.equal(view().find((i) => i.status === "complete")?.events.length, 2);
});

test("a quiet thread is never marked complete and small context budgets still fit", (t) => {
  const { store, add, view, p } = setup(t);
  add("核对名单");
  for (let i = 0; i < 4; i++) add(`安排访谈 ${i}`);
  const item = view().find((i) => i.text === "核对名单")!;
  assert.ok(item.quiet);
  assert.equal(item.status, "open");
  store.editMemory(p.id, item.id, { follow: true });
  assert.equal(agenda(view())[0].id, item.id);
  const m = store.createMeeting("下一场", p.id, "2026-12-19T00:00:00Z");
  assert.equal(store.snapshot(m, 4096).records.length, 0);
  assert.equal(store.snapshot(m, 8000).records[0].id, item.id);
});

test("a completion disputed by minutes does not close a thread or enter the next snapshot", (t) => {
  const { store, p, add, view } = setup(t);
  add("迁移接口");
  const m = add("已完成迁移", "complete");
  const a = m.analyses[0];
  a.minutes = [
    {
      id: randomUUID(),
      analysisId: a.id,
      jobId: randomUUID(),
      created: m.created,
      template: store.snapshot(m).template,
      language: {
        locale: "zh-CN",
        requested: "zh-CN",
        labels: reportLabels["zh-CN"],
      },
      additionalRequirements: "",
      auditIds: [],
      content: { overview: [], sections: [] },
      resolutions: [
        {
          sourceIndex: 0,
          status: "disagreement",
          text: "是否完成尚无定论",
          evidence: [],
        },
      ],
    },
  ];
  store.put("meetings", m);
  assert.equal(agenda(view())[0].text, "迁移接口");
  const next = store.createMeeting("下次", p.id, "2026-12-21T00:00:00Z");
  assert.equal(store.snapshot(next).records[0].status, "open");
});
