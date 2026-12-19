import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { Store } from "../electron/store";
import { languageHttpFixture } from "./language-fixture";
import { Services } from "../electron/services";
import { readVisualStream } from "../electron/visual-stream";
import { SettingsSchema, type Job, type Meeting } from "../shared/types";

const observation = (text: string) => ({
  title: text,
  text,
  uncertain: "",
  contentType: "content",
  parameters: [],
});

async function fixture(t: TestContext, pictures: string[]) {
  const root = mkdtempSync(join(tmpdir(), "visual-batches-"));
  mkdirSync(join(root, "frames"));
  const store = new Store(join(root, "db.sqlite"));
  const meeting = store.createMeeting("synthetic", null);
  meeting.audio = `${meeting.id}.webm`;
  meeting.context!.reportLanguage = "zh-CN";
  meeting.video = {
    width: 320,
    height: 180,
    duration: 1000,
    revision: 0,
    extracted: true,
    hasAudio: false,
    frames: pictures.map((picture, i) => {
      const file = `${randomUUID()}.jpg`;
      writeFileSync(join(root, "frames", file), picture);
      return {
        file,
        id: randomUUID(),
        start: i * 5,
        end: i * 5 + 5,
        title: "",
        text: "",
        uncertain: "",
        excluded: false,
      };
    }),
  };
  store.put("meetings", meeting);
  const requests: {
    images: string[];
    max: number;
    input: any;
    thinking?: boolean;
    stream?: boolean;
    usage?: boolean;
    format: any;
  }[] = [];
  const state = { active: 0, peak: 0, mode: "ok", disconnected: false };
  const server = createServer(async (req, res) => {
    state.peak = Math.max(state.peak, ++state.active);
    let raw = "";
    for await (const part of req) raw += part;
    const body = JSON.parse(raw),
      parts = body.messages[1].content;
    const input = JSON.parse(typeof parts === "string" ? parts : parts[0].text);
    const images: string[] =
      typeof parts === "string"
        ? []
        : parts.flatMap((p: any) =>
            p.image_url
              ? [
                  Buffer.from(
                    p.image_url.url.split(",")[1],
                    "base64",
                  ).toString(),
                ]
              : [],
          );
    requests.push({
      images,
      input,
      max: body.max_tokens,
      thinking: body.chat_template_kwargs?.enable_thinking,
      stream: body.stream,
      usage: body.stream_options?.include_usage,
      format: body.response_format,
    });
    if (
      state.mode === "noSchema" &&
      body.response_format.type === "json_schema"
    ) {
      state.active--;
      return res.writeHead(400).end("unsupported response_format json_schema");
    }
    if (
      state.mode === "noDraftSwitch" &&
      input.frames &&
      body.chat_template_kwargs
    ) {
      state.active--;
      return res.writeHead(422).end("unsupported enable_thinking");
    }
    if (state.mode === "noStream" && body.stream) {
      state.active--;
      return res.writeHead(422).end("streaming unsupported");
    }
    if (state.mode === "noUsage" && body.stream_options) {
      state.active--;
      return res.writeHead(400).end("unknown stream_options");
    }
    if (body.stream && state.mode.startsWith("sse")) {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
      });
      const chunk = (content: string, finish_reason: string | null = null) =>
        `data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason }] })}\r\n\r\n`;
      if (
        state.mode === "sseCancel" ||
        (state.mode === "sseLoop" && images.length > 1)
      ) {
        const timer = setTimeout(() => res.end(), 2500);
        res.on("close", () => {
          clearTimeout(timer);
          state.disconnected = !res.writableEnded;
          state.active--;
        });
        res.write(
          chunk(state.mode === "sseLoop" ? "abcdefgh".repeat(300) : "{"),
        );
        return;
      }
      const first = Buffer.from(
        ': ping\r\n\r\ndata: {"choices":\r\ndata: [{"delta":{"reasoning_content":"思考"}}]}\r\n\r\n',
      );
      const cut = first.indexOf("思") + 1;
      res.write(first.subarray(0, cut));
      await new Promise((resolve) => setTimeout(resolve, 5));
      res.write(first.subarray(cut));
      res.write(chunk(JSON.stringify(observation(images[0]))));
      state.active--;
      if (state.mode === "sseIncomplete") return res.end();
      res.write(
        chunk(
          "",
          state.mode === "sseLength" && requests.length === 1
            ? "length"
            : "stop",
        ),
      );
      return res.end(
        'data: {"choices":[],"usage":{"completion_tokens":25}}\n\ndata: [DONE]\n\n',
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
    state.active--;
    if (state.mode === "offline" && images.includes("E"))
      return res.writeHead(503, { "Retry-After": "180" }).end();
    if (state.mode === "single" && images.length > 1)
      return res.writeHead(400).end("Only one image is supported");
    const frames = images
      .map((text, i) => ({
        frameId: input.imageOrder?.[i],
        ...observation(text),
      }))
      .reverse();
    if (state.mode === "mixedPartial" && images.length === 4) {
      frames.splice(2);
      Object.assign(frames[0], {
        parameters: [
          {
            object: "cell",
            metric: "voltage",
            value: "2",
            unit: "V",
            conditions: [],
          },
        ],
      });
    }
    if (
      state.mode === "splitExclusion" &&
      images.length === 2 &&
      images.includes("A")
    )
      Object.assign(frames[1], { contentType: "participants", text: "" });
    if (
      ["overflow", "splitExclusion"].includes(state.mode) &&
      images.length === 4
    )
      frames.push(frames[0]);
    if (state.mode === "duplicate" && frames.length > 1)
      frames[0].frameId = frames[1].frameId;
    if (["missing", "badRecheck"].includes(state.mode)) frames.pop();
    if (images.length > 1 && state.mode === "unknown")
      frames[0].frameId = "F99";
    if (images.length > 1 && state.mode === "noId") delete frames[0].frameId;
    if (images.length > 1 && state.mode === "loop")
      frames[0].text = "abcdefgh".repeat(250);
    if (images.length > 1 && state.mode === "emptyConditions") {
      for (const frame of frames)
        Object.assign(frame, {
          parameters: [[""], ["", "25 °C", "SOC ≥ 10%"]].map((conditions) => ({
            object: "cell",
            metric: "capacity",
            value: "10",
            unit: "Ah",
            conditions,
          })),
        });
    }
    if (images.length > 1 && state.mode === "parameterLoop") {
      for (const [i, frame] of frames.entries())
        Object.assign(frame, {
          parameters: Array.from({ length: 36 }, (_, n) => ({
            object: "cell",
            metric: "capacity",
            value: "10",
            unit: "Ah",
            conditions: [`${i === 0 ? n % 3 : n} °C`],
          })),
        });
    }
    if (state.mode === "incomplete") {
      if (images.length === 1)
        return res.writeHead(503, { "Retry-After": "180" }).end();
      Object.assign(frames[1], { parameters: null });
    }
    if (state.mode === "noSwitch" && body.chat_template_kwargs)
      return res.writeHead(400).end("unsupported chat_template_kwargs");
    if (languageHttpFixture(input, res)) return;
    if (input.proposedClaims && state.mode === "review") {
      if (images.length > 1 && images.includes("E"))
        return res.writeHead(400).end("Only one image is supported");
      if (images[0] === "F")
        return res.writeHead(503, { "Retry-After": "180" }).end();
    }
    let value: unknown =
      images.length > 1 ? { frames } : observation(images[0]);
    if (
      state.mode === "needsThinking" &&
      body.chat_template_kwargs?.enable_thinking === false
    )
      value = {
        title: "incomplete",
        contentType: "content",
        text: "missing parameters",
      };
    if (state.mode === "badRecheck" && !body.chat_template_kwargs) value = {};
    if (
      state.mode === "exclusion" &&
      body.chat_template_kwargs?.enable_thinking === false
    ) {
      if (images.length > 1) value = { frames: [...frames, frames[0]] };
      else if (images[0] === "A")
        value = { ...observation(""), contentType: "participants" };
    }
    if (input.proposedClaims)
      value = {
        reviews: input.proposedClaims.map((_: unknown, index: number) => ({
          index,
          supported: true,
          novel: true,
          reason: "match",
        })),
      };
    else if (input.sections) value = { supported: true };
    else if (input.claims)
      value = {
        sections: [
          {
            title: "Slides",
            claimIndices: input.claims.map((_: unknown, i: number) => i),
            children: [],
          },
        ],
      };
    else if (input.frames)
      value = {
        claims: input.frames.map((f: any) => ({
          kind: "summary",
          text: `Slide ${f.title}`,
          owner: null,
          due: null,
          targetId: null,
          change: "new",
          evidence: [{ frameId: f.id, sourceId: f.evidenceSources[0].id }],
        })),
      };
    res.end(
      JSON.stringify({
        choices: [
          {
            finish_reason:
              state.mode === "length" && images.length > 1 ? "length" : "stop",
            message: { content: JSON.stringify(value) },
          },
        ],
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
    store.close();
  });
  const settings = SettingsSchema.parse({
    asrUrl: "http://localhost",
    baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    model: "test",
    contextBudget: 232768,
    maxOutputTokens: 32768,
    consent: true,
    visualConsent: true,
  });
  const service = new Services(
    store,
    join(root, "audio"),
    () => settings,
    () => "",
  );
  async function run(retry?: Job) {
    const job = retry ?? service.start(meeting.id, "visuals");
    if (retry) service.retry(job.id);
    while (service.controllers.size)
      await new Promise((resolve) => setTimeout(resolve, 5));
    return store.get<Job>("jobs", job.id);
  }
  const saved = () => store.get<Meeting>("meetings", meeting.id).video!.frames;
  return { run, state, requests, settings, saved, service, meeting, store };
}

test("stream detects repeated tables and extra frames but permits the same table on four slides", async () => {
  const table = Array.from({ length: 14 }, (_, i) => ({
    object: "cell",
    metric: "current",
    value: "10",
    unit: "A",
    conditions: [`${i} °C`],
  }));
  const pages = (n: number) =>
    JSON.stringify({
      frames: Array.from({ length: n }, (_, i) => ({
        frameId: `F${i + 1}`,
        parameters: table,
      })),
    });
  async function read(text: string) {
    const events = text
      .match(/.{1,51}/gs)!
      .map(
        (content) =>
          `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`,
      );
    const body = new Response(
      events.join("") +
        'data: {"choices":[{"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
    ).body!;
    return (await readVisualStream(body, 4)).choices[0];
  }
  assert.equal((await read(pages(4))).finish_reason, "stop");
  assert.equal((await read(pages(7))).finish_reason, "frame_overflow");
  const loop = JSON.stringify(table).repeat(20);
  const result = await read(loop);
  assert.equal(result.finish_reason, "repetition");
  assert.ok(result.message.content.length < loop.length / 2);
});

test("stop a looping visual stream before EOF, audit it and recover serially", async (t) => {
  const f = await fixture(t, ["A", "B"]);
  f.state.mode = "sseLoop";
  assert.equal((await f.run()).status, "complete");
  assert.ok(f.state.disconnected);
  assert.deepEqual(
    f.requests.map((r) => r.images.join("")),
    ["AB", "A", "B"],
  );
  assert.deepEqual(
    f.saved().map((frame) => frame.text),
    ["A", "B"],
  );
  const bodies = f.store.db
    .prepare(
      "select value from meta where key like 'chat-audit:%' order by rowid",
    )
    .all()
    .map((row) => JSON.parse(String(row.value)).response);
  assert.equal(bodies[0].choices[0].finish_reason, "repetition");
  assert.ok(bodies[0].choices[0].message.content.length);
  assert.equal(bodies[1].choices[0].message.reasoning_content, "思考");
  assert.equal(bodies[1].usage.completion_tokens, 25);
});

test("stream truncation preserves output budget retry and incomplete streams never commit", async (t) => {
  const f = await fixture(t, ["A"]);
  f.state.mode = "sseLength";
  assert.equal((await f.run()).status, "complete");
  assert.deepEqual(
    f.requests.map((r) => r.max),
    [8192, 32768],
  );
  const g = await fixture(t, ["B"]);
  g.state.mode = "sseIncomplete";
  assert.equal((await g.run()).status, "failed");
  assert.equal(g.saved()[0].model, undefined);
});

test("cancel an open stream without splitting or persisting a partial observation", async (t) => {
  const f = await fixture(t, ["A", "B"]);
  f.state.mode = "sseCancel";
  const ctrl = new AbortController();
  const task = f.service.prepareVisuals(
    f.meeting,
    {} as Job,
    ctrl.signal,
    () => {},
  );
  while (!f.requests.length) await new Promise((r) => setTimeout(r, 2));
  ctrl.abort();
  await assert.rejects(task, { name: "AbortError" });
  assert.equal(f.requests.length, 1);
  assert.ok(f.saved().every((frame) => !frame.model));
});

test("multi-image requests constrain count and IDs; unsupported schemas fall back once without splitting", async (t) => {
  const f = await fixture(t, ["A", "B", "C", "D", "E", "F"]);
  assert.equal((await f.run()).status, "complete");
  for (const { images, format } of f.requests) {
    assert.equal(format.type, "json_schema");
    const frames = format.json_schema.schema.properties.frames;
    assert.equal(frames.minItems, images.length);
    assert.equal(frames.maxItems, images.length);
    assert.deepEqual(
      frames.items.properties.frameId.enum,
      images.map((_, i) => `F${i + 1}`),
    );
    assert.ok(frames.items.required.includes("parameters"));
  }
  const g = await fixture(t, ["A", "B", "C", "D", "E", "F"]);
  g.state.mode = "noSchema";
  assert.equal((await g.run()).status, "complete");
  assert.deepEqual(
    g.requests.map((r) => [r.format.type, r.images.join("")]),
    [
      ["json_schema", "ABCD"],
      ["json_object", "ABCD"],
      ["json_object", "EF"],
    ],
  );
});

for (const mode of ["noUsage", "noStream"]) {
  test(`remember ${mode} fallback within a visual job`, async (t) => {
    const f = await fixture(t, ["A", "B", "C", "D", "E"]);
    f.state.mode = mode;
    assert.equal((await f.run()).status, "complete");
    assert.deepEqual(
      f.requests.map((r) => r.usage),
      [true, undefined, undefined],
    );
    assert.deepEqual(
      f.requests.map((r) => r.stream),
      mode === "noUsage" ? [true, true, true] : [true, undefined, undefined],
    );
  });
}

test("serial batches bind shuffled results to each timestamp, deduplicate and resume", async (t) => {
  const pictures = ["A", "B", "A", "C", "D", "E", "F"];
  const f = await fixture(t, pictures);
  f.state.mode = "offline";
  const failed = await f.run();
  assert.match(failed.error!, /503/);
  assert.deepEqual(
    f.requests.map((r) => r.images),
    [
      ["A", "B", "C", "D"],
      ["E", "F"],
    ],
  );
  assert.equal(f.requests[0].max, 32768);
  assert.deepEqual(
    f.saved().map((frame) => frame.text),
    [...pictures.slice(0, 5), "", ""],
  );
  f.state.mode = "ok";
  assert.equal((await f.run(failed)).status, "complete");
  assert.equal(f.requests.length, 3);
  assert.deepEqual(f.requests[2].images, ["E", "F"]);
  assert.deepEqual(
    f.saved().map((frame) => frame.text),
    pictures,
  );
  assert.equal(f.state.peak, 1);
});

test("a parameter-only observation reaches original-image verification and the saved report", async (t) => {
  const f = await fixture(t, ["table"]);
  const frame = f.meeting.video!.frames[0];
  Object.assign(frame, {
    model: "test",
    contentType: "content",
    text: "",
    title: "table",
    parameters: [
      {
        object: "Sample",
        metric: "Voltage",
        value: "1.2",
        unit: "V",
        conditions: ["25 °C"],
      },
    ],
  });
  f.store.put("meetings", f.meeting);
  const job = f.service.start(f.meeting.id, "analyze", true);
  while (f.service.controllers.size)
    await new Promise((resolve) => setTimeout(resolve, 5));
  const done = f.store.get<Job>("jobs", job.id);
  assert.equal(done.status, "complete", done.error ?? undefined);
  assert.deepEqual(f.requests.find((r) => r.input.proposedClaims)?.images, [
    "table",
  ]);
  const report = f.store.get<Meeting>("meetings", f.meeting.id).analyses[0];
  assert.deepEqual(report.claims[0].parameterRefs, [
    { frameId: frame.id, index: 0 },
  ]);
});

test("default Qwen speeds extraction and grouping only; reviews retain the configured mode", async (t) => {
  const f = await fixture(t, ["A", "B"]);
  f.settings.model = "Qwen-test";
  const j = f.service.start(f.meeting.id, "analyze", true);
  while (f.service.controllers.size) await new Promise((r) => setTimeout(r, 5));
  assert.equal(f.store.get<Job>("jobs", j.id).status, "complete");
  const gen = f.requests.find(
    (x) => x.input.frames && !x.input.proposedClaims,
  )!;
  assert.equal(gen.thinking, false);
  assert.equal(gen.max, 32768);
  assert.equal(f.requests.find((x) => x.input.claims)!.thinking, false);
  assert.equal(f.requests.find((x) => x.input.sections)!.thinking, undefined);
  assert.equal(
    f.requests.find((x) => x.input.proposedClaims)!.thinking,
    undefined,
  );
  assert.equal(f.state.peak, 1);
});

test("Qwen draft switch rejection falls back once and grouping keeps the service default", async (t) => {
  const f = await fixture(t, ["A", "B"]);
  f.settings.model = "Qwen-test";
  f.state.mode = "noDraftSwitch";
  const j = f.service.start(f.meeting.id, "analyze", true);
  while (f.service.controllers.size) await new Promise((r) => setTimeout(r, 5));
  const done = f.store.get<Job>("jobs", j.id);
  assert.equal(done.status, "complete", done.error ?? "");
  const drafts = f.requests.filter(
    (r) => r.input.frames && !r.input.proposedClaims,
  );
  assert.deepEqual(
    drafts.map((r) => r.thinking),
    [false, undefined],
  );
  assert.deepEqual(drafts[0].images, drafts[1].images);
  assert.equal(f.requests.find((r) => r.input.claims)!.thinking, undefined);
  assert.equal(f.state.peak, 1);
});

test("multi-image review drops to singles after the approved prefix, including on retry", async (t) => {
  const f = await fixture(t, ["A", "B", "C", "D", "E", "F"]);
  f.settings.visionModel = "Qwen-test";
  f.settings.thinkingMode = "enabled";
  f.state.mode = "review";
  const job = f.service.start(f.meeting.id, "analyze", true);
  while (f.service.controllers.size)
    await new Promise((resolve) => setTimeout(resolve, 5));
  const failed = f.store.get<Job>("jobs", job.id);
  assert.match(failed.error!, /503/);
  assert.equal(failed.checkpoint?.length, 2);
  f.state.mode = "ok";
  const done = await f.run(failed);
  assert.equal(done.status, "complete", done.error ?? undefined);
  const reviews = f.requests.filter((r) => r.input.proposedClaims);
  assert.ok(
    f.requests
      .filter((r) => r.images.length && !r.input.proposedClaims)
      .every((r) => r.thinking === false),
  );
  assert.ok(
    f.requests
      .filter((r) => !r.images.length || r.input.proposedClaims)
      .every((r) => r.thinking === true),
  );
  assert.ok(
    f.saved().every((f) => f.observationSource?.thinkingMode === "disabled"),
  );
  assert.deepEqual(
    reviews.map((r) => r.images.join("")),
    ["ABCD", "EF", "E", "F", "F"],
  );
  const saved = f.saved();
  assert.deepEqual(
    reviews[0].input.imageOrder,
    saved.slice(0, 4).map((frame) => frame.id),
  );
  const report = f.store.get<Meeting>("meetings", f.meeting.id).analyses[0];
  assert.deepEqual(
    report.claims.map((claim) => claim.evidence[0].frameId),
    saved.map((frame) => frame.id),
  );
  assert.equal(f.state.peak, 1);
});

for (const mode of [
  "missing",
  "noId",
  "loop",
  "unknown",
  "duplicate",
  "length",
  "single",
]) {
  test(`recover ${mode} without resending valid identifiable results`, async (t) => {
    const pictures = ["A", "B", "C", "D", "E", "F"];
    const f = await fixture(t, pictures);
    f.state.mode = mode;
    assert.equal((await f.run()).status, "complete");
    const sent = f.requests.map((r) => r.images.join(""));
    if (["missing", "noId", "loop"].includes(mode))
      assert.deepEqual(
        sent,
        mode === "missing"
          ? ["ABCD", "A", "EF", "E"]
          : ["ABCD", "D", "EF", "F"],
      );
    else if (mode === "single") assert.deepEqual(sent, ["ABCD", ...pictures]);
    else
      assert.deepEqual(sent, [
        "ABCD",
        "AB",
        "A",
        "B",
        "CD",
        "C",
        "D",
        "EF",
        "E",
        "F",
      ]);
    assert.deepEqual(
      f.saved().map((frame) => frame.text),
      pictures,
    );
    assert.equal(f.state.peak, 1);
  });
}

test("persist valid rows and their cached copies before retrying one invalid row", async (t) => {
  const f = await fixture(t, ["A", "B", "A", "C", "D"]);
  f.state.mode = "incomplete";
  f.settings.model = "qwen-local";
  const failed = await f.run();
  assert.match(failed.error!, /503/);
  assert.deepEqual(
    f.saved().map((x) => x.text),
    ["A", "B", "A", "", "D"],
  );
  f.state.mode = "ok";
  assert.equal((await f.run(failed)).status, "complete");
  assert.deepEqual(
    f.requests.map((x) => x.images.join("")),
    ["ABCD", "C", "C"],
  );
  assert.ok(f.requests.every((r) => r.thinking === false));
  assert.equal(f.state.peak, 1);
});

test("single picture correction may use the original mode, never cache that as non-thinking", async (t) => {
  const f = await fixture(t, ["A", "A"]);
  f.settings.model = "Qwen-local";
  f.settings.thinkingMode = "enabled";
  f.state.mode = "needsThinking";
  f.meeting.video!.frames[1].excluded = true;
  f.store.put("meetings", f.meeting);
  assert.equal((await f.run()).status, "complete");
  assert.equal(f.saved()[0].observationSource?.thinkingMode, "enabled");
  const latest = f.store.get<Meeting>("meetings", f.meeting.id);
  latest.video!.frames[1].excluded = false;
  f.store.put("meetings", latest);
  f.state.mode = "ok";
  assert.equal((await f.run()).status, "complete");
  assert.deepEqual(
    f.requests.map((r) => r.thinking),
    [false, false, true, false],
  );
  assert.equal(f.saved()[1].observationSource?.thinkingMode, "disabled");
  const audit = f.store.db
    .prepare(
      "select value from meta where key like 'chat-audit:%' order by rowid",
    )
    .all();
  assert.deepEqual(
    audit.map((r) => JSON.parse(String(r.value)).thinkingMode),
    ["disabled", "disabled", "enabled", "disabled"],
  );
});

test("explicitly disabled thinking never turns on after a malformed result", async (t) => {
  const f = await fixture(t, ["A"]);
  f.settings.model = "Qwen-local";
  f.settings.thinkingMode = "disabled";
  f.state.mode = "needsThinking";
  assert.equal((await f.run()).status, "failed");
  assert.deepEqual(
    f.requests.map((r) => r.thinking),
    [false, false],
  );
  assert.equal(f.saved()[0].model, undefined);
});

test("ignore empty condition placeholders without dropping real qualifiers or repeating a batch", async (t) => {
  const f = await fixture(t, ["A", "B", "C", "D"]);
  f.state.mode = "emptyConditions";
  assert.equal((await f.run()).status, "complete");
  assert.equal(f.requests.length, 1);
  for (const frame of f.saved())
    assert.deepEqual(
      frame.parameters?.map((p) => p.conditions),
      [[], ["25 °C", "SOC ≥ 10%"]],
    );
});

test("retry a repeated parameter list but keep distinct test conditions", async (t) => {
  const f = await fixture(t, ["A", "B"]);
  f.state.mode = "parameterLoop";
  assert.equal((await f.run()).status, "complete");
  assert.deepEqual(
    f.requests.map((r) => r.images.join("")),
    ["AB", "B"],
  );
  assert.equal(f.saved()[0].parameters?.length, 36);
  assert.equal(f.saved()[1].parameters?.length, 0);
});

test("a verbose caption without parameters still needs review if it is the only valid response", async (t) => {
  const page =
    "The table shows the values for all versions and test conditions.";
  const f = await fixture(t, ["A", page]);
  f.settings.model = "Qwen-local";
  f.state.mode = "missing";
  assert.equal((await f.run()).status, "complete");
  assert.deepEqual(
    f.requests.map((r) => r.thinking),
    [false, undefined, false],
  );
  assert.deepEqual(f.requests[1].images, [page]);
});

test("recheck a lone empty caption from an incomplete fast batch, not a complete batch", async (t) => {
  const f = await fixture(t, ["A", "B"]);
  f.settings.model = "Qwen-local";
  f.state.mode = "missing";
  assert.equal((await f.run()).status, "complete");
  assert.deepEqual(
    f.requests.map((r) => [r.images.join(""), r.thinking]),
    [
      ["AB", false],
      ["B", undefined],
      ["A", false],
    ],
  );
  assert.equal(f.saved()[1].observationSource?.thinkingMode, undefined);
  assert.equal(f.saved()[0].observationSource?.thinkingMode, "disabled");
});

test("an invalid optional reread keeps the valid caption and continues with the missing picture", async (t) => {
  const f = await fixture(t, ["A", "B"]);
  f.settings.model = "Qwen-local";
  f.state.mode = "badRecheck";
  assert.equal((await f.run()).status, "complete");
  assert.deepEqual(
    f.saved().map((frame) => frame.text),
    ["A", "B"],
  );
  assert.ok(
    f
      .saved()
      .every((frame) => frame.observationSource?.thinkingMode === "disabled"),
  );
});

test("cancelling a reread never commits the cancelled response or starts more work", async (t) => {
  const f = await fixture(t, ["A", "B"]);
  f.settings.model = "Qwen-local";
  const controller = new AbortController();
  let calls = 0;
  f.service.chat = async () => {
    if (++calls === 2) controller.abort();
    const value =
      calls === 1
        ? { frames: [{ frameId: "F1", ...observation("A") }] }
        : observation("cancelled");
    return { raw: JSON.stringify(value), value };
  };
  await assert.rejects(
    f.service.prepareVisuals(f.meeting, {} as Job, controller.signal, () => {}),
    { name: "AbortError" },
  );
  assert.equal(calls, 2);
  assert.ok(f.saved().every((frame) => !frame.model));
});

test("verify exclusions even when a split pair returned both rows", async (t) => {
  const f = await fixture(t, ["A", "B", "C", "D"]);
  f.settings.model = "Qwen-local";
  f.state.mode = "splitExclusion";
  assert.equal((await f.run()).status, "complete");
  assert.deepEqual(
    f.requests.map((r) => [r.images.join(""), r.thinking]),
    [
      ["ABCD", false],
      ["AB", false],
      ["A", undefined],
      ["CD", false],
    ],
  );
  assert.equal(f.saved()[0].excluded, false);
  assert.equal(f.saved()[0].text, "A");
});

test("verify a short caption alongside a table in an incomplete batch", async (t) => {
  const f = await fixture(t, ["A", "B", "C", "D"]);
  f.settings.model = "Qwen-local";
  f.state.mode = "mixedPartial";
  assert.equal((await f.run()).status, "complete");
  assert.deepEqual(
    f.requests.map((r) => [r.images.join(""), r.thinking]),
    [
      ["ABCD", false],
      ["C", undefined],
      ["AB", false],
    ],
  );
  assert.equal(f.saved()[3].parameters?.length, 1);
});

test("after overflow, recheck only numeric captions missing parameters in smaller batches", async (t) => {
  const f = await fixture(t, ["2V", "B", "3V", "4V"]);
  f.settings.model = "Qwen-local";
  f.state.mode = "overflow";
  assert.equal((await f.run()).status, "complete");
  assert.deepEqual(
    f.requests.map((r) => [r.images.join(""), r.thinking]),
    [
      ["2VB3V4V", false],
      ["2VB", false],
      ["2V", undefined],
      ["3V4V", false],
      ["3V", undefined],
      ["4V", undefined],
    ],
  );
  assert.equal(f.state.peak, 1);
});

test("recheck a numeric caption after a split to single images", async (t) => {
  const f = await fixture(t, ["2V", "B"]);
  f.settings.model = "Qwen-local";
  f.state.mode = "duplicate";
  assert.equal((await f.run()).status, "complete");
  assert.deepEqual(
    f.requests.map((r) => r.thinking),
    [false, false, undefined, false],
  );
});

test("an exclusion after splitting an oversized response must survive single-image review", async (t) => {
  const f = await fixture(t, ["A", "B"]);
  f.settings.model = "Qwen-local";
  f.state.mode = "exclusion";
  assert.equal((await f.run()).status, "complete");
  assert.deepEqual(
    f.requests.map((r) => [r.images.join(""), r.thinking]),
    [
      ["AB", false],
      ["A", false],
      ["A", undefined],
      ["B", false],
    ],
  );
  assert.deepEqual(
    f.saved().map((f) => f.text),
    ["A", "B"],
  );
  assert.equal(f.saved()[0].excluded, false);
  assert.equal(f.saved()[0].observationSource?.thinkingMode, undefined);
});

test("unsupported thinking override falls back once and records the actual observation mode", async (t) => {
  const f = await fixture(t, ["A", "B", "C", "D", "E"]);
  f.state.mode = "noSwitch";
  f.settings.visionModel = "Qwen-local";
  assert.equal((await f.run()).status, "complete");
  assert.deepEqual(
    f.requests.map((x) => x.thinking),
    [false, undefined, undefined],
  );
  assert.ok(
    f
      .saved()
      .every(
        (x) =>
          x.observationSource?.model === "Qwen-local" &&
          !x.observationSource.thinkingMode,
      ),
  );
});

function bitmap(gray: number, mark = gray) {
  const pixels = Buffer.alloc(32 * 18 * 4, gray);
  for (let i = 3; i < pixels.length; i += 4) pixels[i] = 255;
  pixels[pixels.length - 2] = mark;
  return { pixels, width: 32, height: 18 };
}

const pictureText = (picture: string) =>
  Buffer.from(picture.split(",")[1], "base64").toString();

test("skip only local blanks and force manual recognition even for a blank", async (t) => {
  const f = await fixture(t, ["A", "B", "C"]);
  f.service.decodeScreenshot = (picture) =>
    bitmap(255, pictureText(picture) === "B" ? 90 : 255);
  f.meeting.video!.frames[2].needsRecognition = true;
  f.store.put("meetings", f.meeting);
  assert.equal((await f.run()).status, "complete");
  assert.deepEqual(
    f.requests.map((r) => r.images),
    [["B", "C"]],
  );
  assert.equal(f.saved()[0].contentType, "blank");
  assert.ok(f.saved()[0].excluded);
  assert.equal(f.saved()[0].observationSource, undefined);
  assert.equal(f.saved()[2].text, "C");
});

test("reuse an earlier slide across requests, never a different glyph or a chain of near matches", async (t) => {
  const f = await fixture(t, ["A", "B", "C", "D", "E", "F", "G"]);
  const marks: Record<string, number> = {
    A: 90,
    B: 120,
    C: 150,
    D: 180,
    E: 93,
    F: 96,
    G: 100,
  };
  f.service.decodeScreenshot = (picture) =>
    bitmap(80, marks[pictureText(picture)]);
  assert.equal((await f.run()).status, "complete");
  assert.deepEqual(
    f.requests.map((r) => r.images.join("")),
    ["ABCD", "FG"],
  );
  assert.deepEqual(
    f.saved().map((r) => r.text),
    ["A", "B", "C", "D", "A", "F", "G"],
  );
  assert.equal(new Set(f.saved().map((r) => r.imageHash)).size, 7);
});

test("4K recordings do not synchronously decode bitmaps in the main process", async (t) => {
  const f = await fixture(t, ["A", "B"]);
  Object.assign(f.meeting.video!, { width: 3840, height: 2160 });
  f.store.put("meetings", f.meeting);
  f.service.decodeScreenshot = () => assert.fail("4K bitmap decoded");
  assert.equal((await f.run()).status, "complete");
  assert.deepEqual(f.requests[0].images, ["A", "B"]);
});

test("ordinary photos skip decoding until a compressed size match needs full verification", async (t) => {
  const pictures = [
    "A".repeat(6000),
    "B".repeat(7000),
    "C".repeat(8000),
    "D".repeat(9000),
    "E".repeat(6001),
  ];
  const f = await fixture(t, pictures);
  const decoded: string[] = [];
  const sent: string[][] = [];
  f.service.chat = async (_system, _input, _signal, images = []) => {
    const names = images.map((image) => pictureText(image)[0]);
    sent.push(names);
    const frames = names.map((name, i) => ({
      ...observation(name),
      frameId: `F${i + 1}`,
    }));
    const value = frames.length === 1 ? frames[0] : { frames };
    return { value, raw: JSON.stringify(value) };
  };
  f.service.decodeScreenshot = (picture) => {
    const key = pictureText(picture)[0];
    decoded.push(key);
    return bitmap(80, key === "E" ? 93 : 90);
  };
  assert.equal((await f.run()).status, "complete");
  assert.deepEqual(decoded.sort(), ["A", "E"]);
  assert.deepEqual(sent, [["A", "B", "C", "D"]]);
  assert.equal(f.saved()[4].text, "A");
});

test("brightness changes keep the batch together and dense diagrams split without dropping pictures", async (t) => {
  const f = await fixture(t, ["A", "B", "C", "D", "E", "F", "G"]);
  f.service.decodeScreenshot = (picture) => {
    const n = pictureText(picture).charCodeAt(0) - 65;
    const image = bitmap(n < 2 ? 30 : 220, 20 * n);
    if (n >= 4)
      for (let i = 0; i < image.pixels.length; i += 8)
        image.pixels.fill(0, i, i + 3);
    return image;
  };
  assert.equal((await f.run()).status, "complete");
  assert.deepEqual(
    f.requests.map((r) => r.images.join("")),
    ["ABCD", "EF", "G"],
  );
  assert.equal(f.state.peak, 1);
});

test("similar screenshots keep distinct hashes, and a changed digit keeps independent evidence", async (t) => {
  const f = await fixture(t, ["25A", "25B", "26B"]);
  f.service.decodeScreenshot = (picture) =>
    bitmap(120, pictureText(picture) === "26B" ? 50 : 110);
  assert.equal((await f.run()).status, "complete");
  assert.deepEqual(
    f.requests.map((r) => r.images),
    [["25A", "26B"]],
  );
  assert.deepEqual(
    f.saved().map((frame) => frame.text),
    ["25A", "25A", "26B"],
  );
  assert.equal(new Set(f.saved().map((frame) => frame.imageHash)).size, 3);
});

test("honors smaller saved budgets and separates distant screenshots", async (t) => {
  const f = await fixture(t, ["A", "B", "C", "D"]);
  f.settings.contextBudget = 32768;
  f.settings.maxOutputTokens = 8192;
  Object.assign(f.meeting.video!.frames[3], { start: 300, end: 305 });
  f.store.put("meetings", f.meeting);
  assert.equal((await f.run()).status, "complete");
  assert.deepEqual(
    f.requests.map((r) => r.images),
    [["A", "B"], ["C"], ["D"]],
  );
  assert.ok(f.requests.every((r) => r.max <= 8192));
});
