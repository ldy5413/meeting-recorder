import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, checkEvidence } from "../electron/store";
import { Services } from "../electron/services";
import { bindVisualEvidence } from "../electron/visual-evidence";
import type { Claim, Job, Meeting, Segment } from "../shared/types";
import { languageHttpFixture } from "./language-fixture";

test("truncation still permits one evidence correction without accepting a spliced segment ID", async () => {
  const store = new Store(":memory:");
  const segments = ["first", "second"].map((text, index) => ({
    id: `00000${index}00-0000-4000-8000-00000000000${index}`,
    start: index,
    end: index + 1,
    speaker: "unknown",
    text,
  }));
  const fabricated = segments[0].id.slice(0, 6) + segments[1].id.slice(6);
  const requests: any[] = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    requests.push(JSON.parse(raw));
    const content =
      requests.length === 1
        ? '{"claims":['
        : JSON.stringify({
            claims: [
              {
                kind: "topic",
                text: "second",
                owner: null,
                due: null,
                change: "new",
                targetId: null,
                evidence: [
                  {
                    segmentId: requests.length === 2 ? fabricated : "S2",
                    sourceId: "speech:0",
                  },
                ],
              },
            ],
          });
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        choices: [
          {
            finish_reason: requests.length === 1 ? "length" : "stop",
            message: { content },
          },
        ],
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const service = new Services(
    store,
    "",
    () => ({
      asrUrl: "http://localhost",
      baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
      consent: true,
      contextBudget: 65536,
      model: "synthetic",
      maxOutputTokens: 16384,
    }),
    () => "",
  );
  const refs = new Map(segments.map((s, i) => [`S${i + 1}`, s.id]));
  const bind = (value: unknown) =>
    bindVisualEvidence(value, [], segments, refs);
  try {
    const result = await service.groundedChat(
      "JSON",
      {
        segments: segments.map((s, i) => ({
          id: `S${i + 1}`,
          evidenceSources: [{ id: "speech:0", quote: s.text }],
        })),
      },
      bind,
      undefined,
      [],
      { maxTokens: 8192 },
    );
    assert.deepEqual(
      requests.map((r) => r.max_tokens),
      [8192, 16384, 16384],
    );
    assert.deepEqual(
      JSON.parse(requests[2].messages[1].content).invalidReferences,
      [{ segmentId: fabricated, sourceId: "speech:0", allowedSourceIds: [] }],
    );
    assert.deepEqual(bind(result.value).claims[0].evidence, [
      { segmentId: segments[1].id, quote: "second" },
    ]);
    const audit = JSON.parse(
      store.db
        .prepare("select value from meta where key=?")
        .get(result.auditId)!.value as string,
    );
    assert.match(audit.attempts[0].error, /截断/);
    assert.match(audit.attempts[1].error, /证据编号不存在/);
    assert.equal(audit.attempts[2].error, null);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
  }
});

test("real HTTP speech retry preserves reviewed groups, scopes source IDs and rejects unsupported inference", async () => {
  const root = mkdtempSync(join(tmpdir(), "speech-source-retry-"));
  const store = new Store(join(root, "library.sqlite"));
  const meeting = store.createMeeting("Synthetic speech source retry", null);
  meeting.context!.reportLanguage = "en";
  store.put("meetings", meeting);
  const segments: Segment[] = [
    {
      id: randomUUID(),
      start: 0,
      end: 10,
      speaker: "unknown",
      text: "The benchmark uses the reference polymer.\r\n" + "A".repeat(2700),
    },
    {
      id: randomUUID(),
      start: 10,
      end: 20,
      speaker: "unknown",
      text:
        "The second calculation remains exploratory.\r\n" + "B".repeat(1000),
    },
    {
      id: randomUUID(),
      start: 20,
      end: 30,
      speaker: "unknown",
      text: "The relaxation has not been completed.\r\n" + "C".repeat(1550),
    },
  ];
  store.saveTranscript(meeting.id, 0, segments, {});
  const claim = (text: string, evidence: unknown[]) => ({
    kind: "summary",
    text,
    owner: null,
    due: null,
    targetId: null,
    change: "new",
    evidence,
  });
  let fail = true,
    firstGenerations = 0,
    secondGenerations = 0,
    firstReviews = 0,
    secondReviews = 0;
  let fixtureFailure: unknown;
  const expectedQuotes = new Map<string, string>();
  const server = createServer(async (req, res) => {
    try {
      let body = "";
      for await (const part of req) body += part;
      assert.equal(req.url, "/v1/chat/completions");
      const data = JSON.parse(JSON.parse(body).messages[1].content);
      if (languageHttpFixture(data, res)) return;
      let value: unknown;
      if (data.proposedClaims) {
        const first = data.segments[0].id === segments[0].id;
        if (first) firstReviews++;
        else secondReviews++;
        for (const c of data.proposedClaims as Claim[]) {
          checkEvidence(c.evidence, data.segments);
          for (const e of c.evidence) assert.ok(!("sourceId" in e));
        }
        value = {
          reviews: data.proposedClaims.map((c: Claim, index: number) => ({
            index,
            supported: c.text !== "The relaxation is complete",
            reason: "Synthetic independent evidence review",
          })),
        };
      } else if (data.sections) value = { supported: true };
      else if (data.claims)
        value = {
          sections: [
            {
              title: "Observed calculations",
              claimIndices: data.allowedIndices,
              children: [],
            },
          ],
        };
      else {
        for (const s of data.segments) {
          assert.equal(s.text, segments[Number(s.id.slice(1)) - 1].text);
          assert.equal(
            s.evidenceSources
              .map((source: { quote: string }) => source.quote)
              .join(""),
            s.text,
          );
          for (const source of s.evidenceSources) {
            assert.ok(s.text.includes(source.quote));
            expectedQuotes.set(
              `${segments[Number(s.id.slice(1)) - 1].id}/${source.id}`,
              source.quote,
            );
          }
        }
        if (data.segments[0].id === "S1") {
          firstGenerations++;
          assert.deepEqual(
            data.segments.map((s: Segment) => s.id),
            ["S1"],
          );
          // Reviewed checkpoints made by older models remain resumable.
          value = {
            claims: [
              claim("Reference benchmark", [
                {
                  segmentId: "S1",
                  quote: "The benchmark uses the reference polymer.",
                },
              ]),
            ],
          };
        } else {
          secondGenerations++;
          assert.deepEqual(
            data.segments.map((s: Segment) => s.id),
            ["S2", "S3"],
          );
          assert.deepEqual(
            data.segments[0].evidenceSources.map((s: { id: string }) => s.id),
            ["speech:0"],
          );
          assert.ok(
            data.segments[1].evidenceSources.some(
              (s: { id: string }) => s.id === "speech:1",
            ),
          );
          if (fail) {
            if (secondGenerations === 2) {
              assert.ok(data.correction.includes("sourceId"));
              assert.deepEqual(data.invalidReferences, [
                {
                  segmentId: "S1",
                  sourceId: "speech:0",
                  allowedSourceIds: [],
                },
              ]);
              assert.equal(
                JSON.parse(data.invalidOutput).claims[0].evidence[0].segmentId,
                "S1",
              );
            }
            // Neither an earlier group's segment nor another segment's local ID is valid.
            value = {
              claims: [
                claim("Exploratory calculation", [
                  {
                    segmentId: secondGenerations === 1 ? "S1" : "S2",
                    sourceId: secondGenerations === 1 ? "speech:0" : "speech:1",
                  },
                ]),
              ],
            };
          } else {
            assert.ok(!data.validationError);
            value = {
              claims: [
                claim("Exploratory calculation", [
                  { segmentId: "S2", sourceId: "speech:0" },
                ]),
                claim("Relaxation remains unfinished", [
                  { segmentId: "S3", sourceId: "speech:0" },
                ]),
                claim("The relaxation is complete", [
                  { segmentId: "S3", sourceId: "speech:0" },
                ]),
              ],
            };
          }
        }
      }
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          choices: [
            {
              finish_reason: "stop",
              message: { content: JSON.stringify(value) },
            },
          ],
        }),
      );
    } catch (error) {
      fixtureFailure = error;
      res.statusCode = 500;
      res.end("Synthetic HTTP fixture assertion failed");
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const service = new Services(
    store,
    root,
    () => ({
      asrUrl: "http://localhost",
      baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
      model: "synthetic-fixture",
      contextBudget: 32768,
      consent: true,
    }),
    () => "",
  );
  const wait = async () => {
    const deadline = Date.now() + 10000;
    while (service.controllers.size) {
      if (Date.now() > deadline)
        throw new Error("Synthetic speech analysis timed out");
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    if (fixtureFailure) throw fixtureFailure;
  };
  try {
    const job = service.start(meeting.id, "analyze");
    await wait();
    const failed = store.get<Job>("jobs", job.id);
    assert.equal(failed.status, "failed");
    assert.match(failed.error!, /证据编号不存在/);
    assert.equal(failed.analysisPipeline, 4);
    assert.equal(failed.checkpoint!.length, 1);
    assert.equal(secondReviews, 0);
    assert.equal(store.get<Meeting>("meetings", meeting.id).analyses.length, 0);
    const completed = failed.checkpoint![0];
    const rejectedAudit = store.db
      .prepare("SELECT value FROM meta WHERE key LIKE 'grounding-audit:%'")
      .all()
      .map((row) => JSON.parse(row.value as string))
      .find(
        (audit) =>
          audit.attempts.length === 3 &&
          audit.attempts.every(
            (attempt: { error: string | null }) => attempt.error,
          ),
      );
    assert.ok(
      rejectedAudit,
      "all generations including the independent repair must remain auditable",
    );
    assert.equal(
      JSON.parse(rejectedAudit.attempts[0].raw).claims[0].evidence[0].segmentId,
      "S1",
    );
    assert.equal(
      JSON.parse(rejectedAudit.attempts[1].raw).claims[0].evidence[0].sourceId,
      "speech:1",
    );

    fail = false;
    service.retry(job.id);
    await wait();
    const done = store.get<Job>("jobs", job.id);
    assert.equal(done.status, "complete", done.error ?? "");
    assert.equal(done.analysisPipeline, 4);
    assert.equal(done.checkpoint!.length, 2);
    assert.equal(done.checkpoint![0], completed);
    assert.equal(firstGenerations, 1);
    assert.equal(firstReviews, 1);
    assert.equal(secondGenerations, 4);
    assert.equal(secondReviews, 1);
    assert.equal(store.all<Job>("jobs").length, 1);
    const checkpoint = JSON.parse(done.checkpoint![1]);
    assert.equal(checkpoint.speechQuoteBindings.length, 3);
    assert.equal(JSON.parse(checkpoint.generationRaw).claims.length, 3);
    assert.equal(
      JSON.parse(checkpoint.verificationRaw).reviews[2].supported,
      false,
    );
    for (const binding of checkpoint.speechQuoteBindings)
      assert.equal(
        binding.quote,
        expectedQuotes.get(`${binding.segmentId}/${binding.sourceId}`),
      );
    for (const c of checkpoint.claims as Claim[]) {
      checkEvidence(c.evidence, segments);
      assert.equal(
        c.evidence[0].quote,
        expectedQuotes.get(`${c.evidence[0].segmentId}/speech:0`),
      );
    }
    const result = store.get<Meeting>("meetings", meeting.id).analyses[0];
    assert.deepEqual(
      result.claims.map((c) => c.text),
      [
        "Reference benchmark",
        "Exploratory calculation",
        "Relaxation remains unfinished",
      ],
    );
    assert.equal(store.all("records").length, 0);
    const audit = store.db
      .prepare(
        "SELECT value FROM meta WHERE key LIKE 'analysis-audit:%' ORDER BY rowid DESC LIMIT 1",
      )
      .get()!;
    assert.deepEqual(
      JSON.parse(audit.value as string).speechQuoteBindings,
      checkpoint.speechQuoteBindings,
    );
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
  }
});
