import { test } from "node:test";
import assert from "node:assert/strict";
import { basicMinutes, checkedBrief } from "../shared/basic-minutes";
import { Store } from "../electron/store";
import {
  jobFailureHint,
  meetingStatus,
  visibleJobs,
} from "../src/meeting-model";
import type { Analysis, Claim, Job, Meeting } from "../shared/types";

function fixture() {
  const claim: Claim = {
    kind: "topic",
    text: "讨论接口",
    owner: null,
    due: null,
    change: "new",
    targetId: null,
    evidence: [{ segmentId: "s", quote: "讨论接口" }],
  };
  const analysis: Analysis = {
    id: "a",
    created: "",
    version: 1,
    raw: "",
    editedNotes: null,
    claims: [
      claim,
      {
        ...claim,
        kind: "todo",
        text: "有测试环境后验证",
        owner: "甲",
        due: "周五",
      },
      { ...claim, kind: "summary", text: "讨论测试环境" },
      { ...claim, kind: "todo", text: "提交报告" },
      { ...claim, kind: "decision", text: "保留接口" },
      {
        ...claim,
        kind: "summary",
        text: "图中显示参数",
        evidence: [{ frameId: "f", quote: "参数" }],
      },
    ],
  };
  const meeting: Meeting = {
    id: "m",
    title: "fixture",
    projectId: null,
    created: "",
    version: 1,
    audio: "test.wav",
    status: "ready",
    sampleRate: 16000,
    speakers: {},
    segments: [
      { id: "s", speaker: "speaker-1", text: "讨论接口", start: 0, end: 1 },
    ],
    analyses: [analysis],
  };
  const job: Job = {
    id: "j",
    kind: "synthesize",
    status: "failed",
    step: "",
    error: "test",
    created: "",
    version: 1,
    meetingId: meeting.id,
    sourceAnalysisId: analysis.id,
    remoteId: null,
  };
  return { analysis, meeting, job };
}

test("basic minutes keep every original source and distinct actions, including owners and deadlines", () => {
  const { meeting, analysis, job } = fixture();
  const before = structuredClone(meeting);
  const sections = basicMinutes(meeting, analysis);
  assert.deepEqual(
    sections.map((s) => [s.kind, s.indices]),
    [
      ["summary", [2]],
      ["decision", [4]],
      ["todo", [1, 3]],
      ["topic", [0]],
      ["visualSource", [5]],
    ],
  );
  assert.deepEqual(meeting, before);
  assert.equal(meetingStatus(meeting, [job]).text, "基础版纪要");
  assert.equal(
    meetingStatus(meeting, [{ ...job, status: "running" }]).text,
    "正在提炼纪要",
  );
});

test("retries show the latest actionable state while technical failures leave basic minutes available", () => {
  const { meeting, job } = fixture();
  assert.equal(jobFailureHint(meeting, job), "基础版纪要可用，可重试提炼。");
  assert.equal(
    jobFailureHint(meeting, { ...job, error: "HTTP 401" }),
    "请在服务设置中检查访问凭据。",
  );
  const finished: Job = {
    ...job,
    id: "retry",
    status: "complete",
    error: null,
  };
  assert.deepEqual(visibleJobs(meeting, [job, finished]), []);
  const active: Job = { ...job, status: "running", error: null };
  assert.deepEqual(visibleJobs(meeting, [active, finished]), [active]);
  assert.deepEqual(visibleJobs(meeting, [finished, job]), [job]);
});

test("a checked brief shows unresolved actions separately and never overrides a formal version", () => {
  const { meeting, job, analysis } = fixture();
  job.brief = {
    items: [
      { headings: ["决定"], point: { text: "保留接口", sourceIndices: [4] } },
    ],
    rejected: 1,
    rejectedSources: [2, 5],
    missing: [2],
  };
  assert.deepEqual(checkedBrief(meeting, analysis, [job])?.references, [2, 5]);
  assert.deepEqual(checkedBrief(meeting, analysis, [job])?.pending, [1, 3]);
  assert.equal(meetingStatus(meeting, [job]).text, "精简版纪要");
  assert.equal(
    checkedBrief(meeting, analysis, [{ ...job, status: "cancelled" }]),
    undefined,
  );
  assert.equal(
    checkedBrief(meeting, analysis, [{ ...job, sourceAnalysisId: "old" }]),
    undefined,
  );
  assert.equal(
    checkedBrief({ ...meeting, version: 2 }, analysis, [job]),
    undefined,
  );
  analysis.minutes = [
    { id: "official" } as NonNullable<Analysis["minutes"]>[number],
  ];
  assert.equal(checkedBrief(meeting, analysis, [job]), undefined);
});

test("cached library badge follows synthesis changes without a meeting edit", () => {
  const { meeting, job } = fixture();
  const store = new Store(":memory:");
  try {
    store.put("meetings", meeting);
    const badge = () =>
      meetingStatus(store.meetingList(store.jobViews())[0], store.jobViews())
        .text;
    assert.equal(badge(), "基础版纪要");
    job.brief = {
      items: [
        { headings: ["决定"], point: { text: "保留接口", sourceIndices: [4] } },
      ],
      rejected: 1,
      missing: [2],
    };
    store.put("jobs", job);
    assert.equal(badge(), "精简版纪要");
    job.status = "cancelled";
    store.put("jobs", job);
    assert.equal(badge(), "基础版纪要");
  } finally {
    store.close();
  }
});
test("stale or empty analyses never yield basic minutes, and a failed update preserves official minutes", () => {
  const { meeting, analysis, job } = fixture();
  meeting.version++;
  assert.deepEqual(basicMinutes(meeting, analysis), []);
  assert.equal(meetingStatus(meeting, [job]).text, "已有转录");
  meeting.version--;
  analysis.visual = { revision: 2, frames: [] };
  assert.deepEqual(basicMinutes(meeting, analysis), []);
  delete analysis.visual;
  assert.deepEqual(basicMinutes(meeting, { ...analysis, claims: [] }), []);
  analysis.minutes = [
    { id: "official" } as NonNullable<Analysis["minutes"]>[number],
  ];
  assert.deepEqual(basicMinutes(meeting, analysis), []);
  assert.equal(meetingStatus(meeting, [job]).text, "已有纪要");
});
