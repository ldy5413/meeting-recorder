import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { ModelOutputError, Services } from "../electron/services";
import { Store } from "../electron/store";
import type { Job } from "../shared/types";
import { languageFixture } from "./language-fixture";

async function analyze(t: TestContext, reply: (data: any) => unknown) {
  const store = new Store(
    join(mkdtempSync(join(tmpdir(), "analysis-repair-")), "db.sqlite"),
  );
  t.after(() => store.close());
  const { id } = store.createMeeting("Synthetic", null);
  const segments = [0, 1, 2].map((n) => ({
    id: randomUUID(),
    start: n,
    end: n + 1,
    text: `Observation ${n}`,
    speaker: "unknown",
  }));
  store.saveTranscript(id, 0, segments, {});
  const service = new Services(
    store,
    "",
    () => ({
      baseUrl: "http://localhost",
      asrUrl: "http://localhost",
      model: "test",
      consent: true,
      contextBudget: 32000,
    }),
    () => "",
  );
  service.chat = async (_system, data: any) => {
    const language = languageFixture(data);
    if (language) return language;
    const value =
      data.proposedClaims || data.claims
        ? reply(data)
        : {
            claims: segments.map((s) => ({
              kind: "topic",
              text: s.text,
              owner: null,
              due: null,
              targetId: null,
              change: "new",
              evidence: [{ segmentId: s.id, quote: s.text }],
            })),
          };
    return { value, raw: JSON.stringify(value) };
  };
  const job = service.start(id, "analyze");
  while (service.controllers.size) await new Promise((r) => setTimeout(r, 5));
  return {
    store,
    saved: store.get<Job>("jobs", job.id),
    analysis: store.activeMeeting(id).analyses[0],
  };
}

const verdict = (index: number) => ({
  index,
  supported: index !== 1,
  reason: "checked",
});

test("recheck speech subsets with original IDs and preserve rejections, including after truncation", async (t) => {
  const batches: number[][] = [];
  const { saved, analysis } = await analyze(t, (data) => {
    if (data.proposedClaims) {
      batches.push(data.allowedIndices);
      assert.deepEqual(
        data.proposedClaims.map((c: any) => c.index),
        data.allowedIndices,
      );
      if (data.allowedIndices.length === 3) {
        if (data.validationError)
          assert.match(
            data.validationError,
            /遗漏 \[1,2\].*重复 \[0\].*越界 \[99\]/,
          );
        return { reviews: [0, 0, 99].map(verdict) };
      }
      if (data.allowedIndices.length === 2)
        throw new ModelOutputError("truncated", "{", 1024);
      return { reviews: data.allowedIndices.map(verdict) };
    }
    if (data.sections) return { supported: true };
    return { sections: [{ title: "Checked", claimIndices: [0, 1] }] };
  });
  assert.equal(saved.status, "complete", saved.error ?? "");
  assert.deepEqual(batches, [
    [0, 1, 2],
    [0, 1, 2],
    [0, 1],
    [0, 1],
    [0],
    [1],
    [2],
  ]);
  assert.deepEqual(
    analysis.claims.map((c) => c.text),
    ["Observation 0", "Observation 2"],
  );
  assert.deepEqual(analysis.sections, [
    { title: "Checked", claimIndices: [0, 1], children: [] },
  ]);
  const checkpoint = JSON.parse(saved.checkpoint![0]);
  assert.deepEqual(
    JSON.parse(checkpoint.verificationRaw).reviews,
    [0, 1, 2].map(verdict),
  );
});

for (const failure of ["indices", "heading"]) {
  test(`persistent ${failure} errors keep all vetted claims under a neutral uncached heading`, async (t) => {
    let requests = 0;
    const { store, saved, analysis } = await analyze(t, (data) => {
      if (data.proposedClaims)
        return { reviews: data.allowedIndices.map(verdict) };
      if (data.sections)
        return { supported: false, reason: "incorrect person" };
      if (++requests === 2 && failure === "heading")
        assert.equal(data.chapterFeedback, "incorrect person");
      return {
        sections: [
          {
            title: "Invented person",
            claimIndices: failure === "indices" ? [0] : [0, 1],
            children: [],
          },
        ],
      };
    });
    assert.equal(saved.status, "complete", saved.error ?? "");
    assert.equal(requests, 2);
    assert.deepEqual(analysis.sections, [
      { title: "议题", claimIndices: [0, 1], children: [] },
    ]);
    assert.equal(
      store.db
        .prepare("SELECT count(*) n FROM meta WHERE key LIKE 'chapter-cache:%'")
        .get()!.n,
      0,
    );
  });
}

test("review transport failures never split or save unverified claims", async (t) => {
  let calls = 0;
  const { saved, analysis } = await analyze(t, () => {
    calls++;
    throw new Error("connection unavailable");
  });
  assert.equal(calls, 1);
  assert.equal(saved.error, "connection unavailable");
  assert.equal(analysis, undefined);
});
