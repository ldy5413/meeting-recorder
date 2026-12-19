import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, checkEvidence } from "../electron/store";
import { Services } from "../electron/services";
import type {
  Claim,
  Job,
  Meeting,
  Segment,
  VisualFrame,
} from "../shared/types";
import { languageHttpFixture } from "./language-fixture";

test("dense visual speech catalogs fit the HTTP budget and retry preserves reviewed speech checkpoints", async () => {
  const root = mkdtempSync(join(tmpdir(), "visual-speech-budget-"));
  const audio = join(root, "audio");
  mkdirSync(audio);
  mkdirSync(join(root, "frames"));
  const store = new Store(join(root, "library.sqlite"));
  const meeting = store.createMeeting("Synthetic dense visual context", null);
  meeting.context!.reportLanguage = "en";
  const frame: VisualFrame = {
    id: randomUUID(),
    file: `${randomUUID()}.jpg`,
    start: 0,
    end: 5,
    title: "Synthetic observation",
    text: "The displayed sample remains exploratory.",
    uncertain: "",
    excluded: false,
    contentType: "content",
    parameters: [],
    model: "synthetic-fixture",
  };
  writeFileSync(join(root, "frames", frame.file), "synthetic image bytes");
  meeting.mediaType = "video";
  meeting.video = {
    duration: 10,
    width: 100,
    height: 100,
    hasAudio: true,
    revision: 1,
    extracted: true,
    frames: [frame],
  };
  store.put("meetings", meeting);
  const segments: Segment[] = Array.from({ length: 4 }, (_, index) => ({
    id: randomUUID(),
    start: index,
    end: index + 1,
    speaker: "unknown",
    text: "这是尚未确认完成的讨论。" + "字".repeat(2350),
  }));
  store.saveTranscript(meeting.id, 0, segments, {});
  const makeClaim = (text: string, evidence: unknown[]) => ({
    kind: "summary",
    text,
    owner: null,
    due: null,
    targetId: null,
    change: "new",
    evidence,
  });
  const budget = 32768;
  let fail = true,
    speechGenerations = 0,
    denseGenerations = 0,
    smallGenerations = 0,
    imageReviews = 0;
  let fixtureFailure: unknown;
  let selectedSpeechQuote = "";
  const server = createServer(async (req, res) => {
    try {
      let body = "";
      for await (const part of req) body += part;
      const request = JSON.parse(body);
      const parts = request.messages[1].content;
      const content =
        typeof parts === "string"
          ? parts
          : parts.find((part: { type: string }) => part.type === "text").text;
      const imageCount =
        typeof parts === "string"
          ? 0
          : parts.filter((part: { type: string }) => part.type === "image_url")
              .length;
      const inputBytes =
        Buffer.byteLength(request.messages[0].content + content) +
        256 +
        imageCount * 8192;
      assert.ok(request.max_tokens >= 256);
      assert.ok(
        inputBytes + request.max_tokens <= budget,
        "every actual HTTP request must fit its configured budget",
      );
      const data = JSON.parse(content);
      if (languageHttpFixture(data, res)) return;
      let value: unknown;
      if (data.proposedClaims) {
        for (const c of data.proposedClaims as Claim[])
          checkEvidence(c.evidence, data.segments, data.frames ?? []);
        for (const s of data.segments)
          assert.equal(
            s.text,
            segments.find((original) => original.id === s.id)!.text,
          );
        if (data.frames) {
          imageReviews++;
          assert.equal(imageCount, 1);
          assert.ok(
            parts.some((part: { image_url?: { url: string } }) =>
              part.image_url?.url.startsWith("data:image/jpeg;base64,"),
            ),
          );
          assert.equal(
            data.proposedClaims[0].evidence[0].quote,
            selectedSpeechQuote,
          );
          assert.equal(data.proposedClaims[0].evidence[1].quote, frame.text);
        }
        value = {
          reviews: data.proposedClaims.map((_: unknown, index: number) => ({
            index,
            supported: true,
            novel: true,
            meetingRelated: true,
            topicSegmentId: data.segments[0].id,
            reason: "Synthetic evidence review",
          })),
        };
      } else if (data.sections) value = { supported: true };
      else if (data.claims)
        value = {
          sections: [
            {
              title: "Observed discussion",
              claimIndices: data.allowedIndices,
              children: [],
            },
          ],
        };
      else if (!data.frames) {
        speechGenerations++;
        assert.equal(data.segments.length, 1);
        const segment = data.segments[0];
        assert.equal(
          segment.text,
          segments[Number(segment.id.slice(1)) - 1].text,
        );
        value = {
          claims: [
            makeClaim(`Speech observation ${speechGenerations}`, [
              { segmentId: segment.id, quote: "这是尚未确认完成的讨论。" },
            ]),
          ],
        };
      } else {
        assert.equal(imageCount, 0);
        for (const s of data.segments) {
          assert.ok(
            !("text" in s),
            "visual generation must not send the same speech twice",
          );
          assert.equal(
            s.evidenceSources
              .map((source: { quote: string }) => source.quote)
              .join(""),
            segments[Number(s.id.slice(1)) - 1].text,
          );
        }
        if (data.segments.length === 3) {
          denseGenerations++;
          if (denseGenerations === 3) {
            assert.match(data.repairErrors.join(" "), /画面证据编号不存在/);
            assert.equal(data.invalidOutput, undefined);
          }
          assert.deepEqual(
            data.segments.map((s: Segment) => s.id),
            ["S1", "S2", "S3"],
          );
          const duplicated = {
            ...data,
            segments: data.segments.map((s: Segment) => ({
              ...s,
              text: segments[Number(s.id.slice(1)) - 1].text,
            })),
          };
          assert.ok(
            Buffer.byteLength(JSON.stringify(duplicated)) > budget,
            "restoring duplicate transcript text reproduces the old budget regression",
          );
          value = fail
            ? {
                claims: [
                  makeClaim("Invalid fixture reference", [
                    { frameId: frame.id, sourceId: "text:999" },
                  ]),
                ],
              }
            : // No independent facts are proposed from this dense synthetic group.
              { claims: [] };
        } else {
          smallGenerations++;
          assert.equal(data.segments.length, 1);
          assert.equal(data.segments[0].id, "S4");
          const source = data.segments[0].evidenceSources[0];
          selectedSpeechQuote = source.quote;
          value = {
            claims: [
              makeClaim("Visual context remains exploratory", [
                { segmentId: "S4", sourceId: source.id },
                {
                  frameId: frame.id,
                  sourceId: data.frames[0].evidenceSources[0].id,
                },
              ]),
            ],
          };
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
      res.end("Synthetic budget fixture assertion failed");
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const service = new Services(
    store,
    audio,
    () => ({
      asrUrl: "http://localhost",
      baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
      model: "synthetic-fixture",
      contextBudget: budget,
      consent: true,
      visualConsent: true,
    }),
    () => "",
  );
  const wait = async () => {
    const deadline = Date.now() + 10000;
    while (service.controllers.size) {
      if (Date.now() > deadline)
        throw new Error("Synthetic dense visual analysis timed out");
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    if (fixtureFailure) throw fixtureFailure;
  };
  try {
    const job = service.start(meeting.id, "analyze", true);
    await wait();
    const failed = store.get<Job>("jobs", job.id);
    assert.equal(failed.status, "failed");
    assert.match(failed.error!, /画面证据编号不存在/);
    assert.equal(
      denseGenerations,
      3,
      "generation, correction and independent repair must fit the HTTP budget",
    );
    assert.equal(failed.checkpoint!.length, 4);
    const completed = [...failed.checkpoint!];
    fail = false;
    service.retry(job.id);
    await wait();
    const done = store.get<Job>("jobs", job.id);
    assert.equal(done.status, "complete", done.error ?? "");
    assert.equal(done.analysisPipeline, 6);
    assert.deepEqual(done.checkpoint!.slice(0, 4), completed);
    assert.equal(done.checkpoint!.length, 6);
    assert.equal(speechGenerations, 4);
    assert.equal(denseGenerations, 4);
    assert.equal(smallGenerations, 1);
    assert.equal(imageReviews, 1);
    const mixed = JSON.parse(done.checkpoint![5]);
    assert.equal(mixed.speechQuoteBindings[0].quote, selectedSpeechQuote);
    assert.equal(mixed.quoteBindings[0].quote, frame.text);
    assert.deepEqual(mixed.claims[0].evidence, [
      { segmentId: segments[3].id, quote: selectedSpeechQuote },
      { frameId: frame.id, quote: frame.text },
    ]);
    const analysis = store.get<Meeting>("meetings", meeting.id).analyses[0];
    assert.equal(analysis.mode, "visual");
    assert.equal(analysis.claims.length, 5);
    assert.equal(store.all<Job>("jobs").length, 1);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
  }
});
