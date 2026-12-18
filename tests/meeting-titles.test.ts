import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { suggestTitles } from "../electron/meeting-titles";
import { Services } from "../electron/services";
import { Store } from "../electron/store";
import { reportLabels } from "../shared/language";
import type { Analysis } from "../shared/types";

const titles = ["API validation", "API test coverage", "API verification plan"];
function fixture(t: { after: (fn: () => void) => void }) {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const meeting = store.createMeeting("Private name", null);
  const analysis: Analysis = {
    id: randomUUID(),
    created: meeting.created,
    version: meeting.version,
    raw: "private model output",
    editedNotes: "private notes",
    claims: [
      {
        kind: "topic",
        text: "Review API validation",
        owner: null,
        due: null,
        targetId: null,
        change: "new",
        evidence: [{ segmentId: randomUUID(), quote: "private evidence" }],
      },
    ],
  };
  meeting.analyses.push(analysis);
  store.put("meetings", meeting);
  const service = new Services(
    store,
    "",
    () => ({
      model: "fixture",
      baseUrl: "http://localhost",
      asrUrl: "http://localhost",
      consent: true,
      contextBudget: 4096,
    }),
    () => "",
  );
  const request = {
    op: "meeting.suggestTitles" as const,
    id: meeting.id,
    analysisId: analysis.id,
  };
  return { store, meeting, analysis, service, request };
}

test("title generation uses only the selected minutes and their language", async (t) => {
  const { store, meeting, analysis, service, request } = fixture(t);
  const minutes = {
    id: randomUUID(),
    analysisId: analysis.id,
    jobId: randomUUID(),
    created: meeting.created,
    auditIds: [],
    additionalRequirements: "private instructions",
    language: {
      requested: "en" as const,
      locale: "en",
      labels: reportLabels.en,
    },
    template: store.snapshot(meeting).template,
    content: {
      overview: [{ text: "Service integration", sourceIndices: [0] }],
      sections: [
        {
          title: "Plan",
          items: [{ text: "Verify endpoints", sourceIndices: [0] }],
          children: [],
        },
      ],
    },
  };
  analysis.minutes = [
    minutes,
    {
      ...minutes,
      id: randomUUID(),
      content: {
        overview: [{ text: "other version", sourceIndices: [0] }],
        sections: [],
      },
    },
  ];
  store.put("meetings", meeting);
  service.chat = async (_, data) => {
    assert.deepEqual(data, {
      locale: "en",
      points: ["Service integration", "Plan: Verify endpoints"],
      avoid: [],
    });
    return { raw: JSON.stringify({ titles }), value: { titles } };
  };
  assert.deepEqual(
    await suggestTitles(service, { ...request, minutesId: minutes.id }),
    titles,
  );
  assert.deepEqual(store.activeMeeting(meeting.id), meeting);
});

test("legacy claims are bounded and a repeated batch is corrected", async (t) => {
  const { store, meeting, analysis, service, request } = fixture(t);
  analysis.claims.push({ ...analysis.claims[0], text: "验证".repeat(4000) });
  store.put("meetings", meeting);
  const previous = ["API review", "Tests", "Verification"];
  let calls = 0;
  service.chat = async (system, data) => {
    if (!calls++) {
      assert.match(JSON.stringify(data), /Review API validation/);
      assert.doesNotMatch(JSON.stringify(data), /private/i);
      assert.ok(Buffer.byteLength(system + JSON.stringify(data)) + 512 <= 4096);
      assert.deepEqual((data as any).avoid, previous);
      return {
        raw: JSON.stringify({ titles: previous }),
        value: { titles: previous },
      };
    }
    return { raw: JSON.stringify({ titles }), value: { titles } };
  };
  assert.deepEqual(
    await suggestTitles(service, { ...request, previous }),
    titles,
  );
  assert.equal(calls, 2);
});

test("a long first point still fits a 4K request with a full previous batch", async (t) => {
  const { store, meeting, analysis, service, request } = fixture(t);
  analysis.claims[0].text = "接口验证" + "🧪".repeat(500);
  store.put("meetings", meeting);
  const previous = ["甲", "乙", "丙"].map((s) => s.repeat(120));
  service.chat = async (system, data) => {
    const payload = JSON.stringify(data);
    assert.match(payload, /接口验证/);
    assert.doesNotMatch(payload, /\\ud[89ab]/i);
    assert.ok(Buffer.byteLength(system + payload) + 1280 <= 4096);
    return { raw: JSON.stringify({ titles }), value: { titles } };
  };
  assert.deepEqual(
    await suggestTitles(service, { ...request, previous }),
    titles,
  );
});

test("invalid titles and missing sources never change the meeting", async (t) => {
  const { store, meeting, analysis, service, request } = fixture(t);
  let calls = 0;
  await assert.rejects(
    suggestTitles(service, { ...request, analysisId: randomUUID() }),
    /分析版本不存在/,
  );
  await assert.rejects(
    suggestTitles(service, { ...request, minutesId: randomUUID() }),
    /纪要版本不存在/,
  );
  for (const invalid of [
    ["A", "B"],
    ["A", "a ", "B"],
    ["A", "B", " "],
    ["A", "B", "C\nD"],
  ]) {
    service.chat = async () => {
      calls++;
      return { raw: "{}", value: { titles: invalid } };
    };
    await assert.rejects(suggestTitles(service, request), /标题/);
  }
  assert.equal(calls, 8);
  analysis.claims = [];
  store.put("meetings", meeting);
  await assert.rejects(
    suggestTitles(service, request),
    /没有可用于生成标题的内容/,
  );
  assert.equal(calls, 8);
  assert.deepEqual(store.activeMeeting(meeting.id), meeting);
});
