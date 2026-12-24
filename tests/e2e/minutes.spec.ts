import { test, expect, _electron as electron } from "@playwright/test";
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { Store } from "../../electron/store";
import { reportLabels } from "../../shared/language";
import { minutesFixture } from "../minutes-fixture";
import { languageHttpFixture } from "../language-fixture";
import type { Analysis, Meeting, VisualFrame } from "../../shared/types";

test("end recording delivers a transcript and verified minutes without a manual retry", async () => {
  const directory = mkdtempSync(join(tmpdir(), "recording-minutes-"));
  const id = randomUUID();
  const segment = {
    id: randomUUID(),
    start: 0,
    end: 1,
    speaker: "unknown",
    text: "讨论接口验证。",
  };
  let uploads = 0,
    compositions = 0;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    if (req.url === "/jobs") {
      uploads++;
      return res.end(JSON.stringify({ id }));
    }
    if (req.url === `/jobs/${id}`)
      return res.end(
        JSON.stringify({ status: "complete", segments: [segment] }),
      );
    const data = JSON.parse(JSON.parse(body).messages[1].content);
    if (data.minutesTask === "compose" && ++compositions === 1)
      return res.writeHead(503).end("temporarily unavailable");
    if (languageHttpFixture(data, res)) return;
    let value;
    if (data.proposedClaims)
      value = { reviews: [{ index: 0, supported: true, reason: "直接证据" }] };
    else if (data.sections) value = { supported: true };
    else if (data.claims)
      value = { sections: [{ title: "议题", claimIndices: [0] }] };
    else
      value = {
        claims: [
          {
            kind: "topic",
            text: segment.text,
            owner: null,
            due: null,
            change: "new",
            targetId: null,
            evidence: [{ segmentId: "S1", sourceId: "speech:0" }],
          },
        ],
      };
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
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as any).port}`;
  writeFileSync(
    join(directory, "settings.json"),
    JSON.stringify({
      asrMode: "remote",
      asrUrl: url,
      baseUrl: url,
      model: "fixture",
      contextBudget: 32000,
      consent: true,
      uiLanguage: "zh-CN",
    }),
  );
  const app = await electron.launch({
    args: [
      ".",
      "--lang=zh-CN",
      "--use-fake-device-for-media-stream",
      "--use-fake-ui-for-media-stream",
    ],
    env: { ...process.env, MEETING_DATA_DIR: directory },
  });
  try {
    const page = await app.firstWindow();
    await page
      .getByRole("button", { name: "＋ 新建会议", exact: true })
      .click();
    await page
      .getByPlaceholder("例如：产品周会 · 第 36 周")
      .fill("纪要自动恢复测试");
    await page.getByRole("button", { name: "创建并准备录制" }).click();
    await page.getByLabel("同时录制系统声音").uncheck();
    await page.getByRole("button", { name: "● 开始录音", exact: true }).click();
    await expect(page.locator(".record-banner")).toContainText("00:01");
    await page.getByRole("button", { name: "结束并生成纪要" }).click();
    await expect(page.locator(".minutes-overview")).toContainText(
      segment.text,
      { timeout: 15000 },
    );
    const state = await page.evaluate(() =>
      window.meeting.invoke({ op: "state" }),
    );
    expect(state.meetings[0].segments).toEqual([segment]);
    expect(uploads).toBe(1);
    expect(compositions).toBe(2);
  } finally {
    await app.close();
    server.closeAllConnections();
    server.close();
  }
});

test("an incomplete synthesis displays checked body points separately from excluded actions and official history", async () => {
  const directory = mkdtempSync(join(tmpdir(), "brief-ui-"));
  const store = new Store(join(directory, "library", "library.sqlite"));
  const { id } = store.createMeeting("精简版交互测试", null);
  const segment = {
    id: randomUUID(),
    start: 0,
    end: 2,
    speaker: "speaker-1",
    text: "讨论环境配置。安排验证。",
  };
  const meeting = store.saveTranscript(id, 0, [segment], {});
  const claim = {
    text: "讨论环境配置",
    owner: null,
    due: null,
    targetId: null,
    change: "new" as const,
    evidence: [{ segmentId: segment.id, quote: segment.text }],
  };
  const analysis: Analysis = {
    id: randomUUID(),
    version: meeting.version,
    created: new Date().toISOString(),
    raw: "[]",
    editedNotes: null,
    claims: [
      { ...claim, kind: "topic" },
      { ...claim, text: "安排验证", kind: "todo" },
    ],
  };
  meeting.analyses.push(analysis);
  store.put("meetings", meeting);
  const job = {
    id: randomUUID(),
    meetingId: id,
    sourceAnalysisId: analysis.id,
    kind: "synthesize",
    version: meeting.version,
    created: analysis.created,
    status: "failed",
    step: "检查全场内容覆盖 1/1",
    error: "待补充",
    brief: {
      items: [
        {
          headings: ["项目进展"],
          point: { text: "已核对的环境配置", sourceIndices: [0] },
        },
      ],
      rejected: 1,
      missing: [1],
    },
  };
  store.put("jobs", job);
  store.close();
  const app = await electron.launch({
    args: [".", "--lang=zh-CN"],
    env: { ...process.env, MEETING_DATA_DIR: directory },
  });
  try {
    const page = await app.firstWindow();
    await page.locator(".meeting-row").click();
    await expect(
      page.getByRole("heading", { name: "精简版纪要", exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText("已核对的环境配置", { exact: true }),
    ).toBeVisible();
    await expect(page.getByText("未纳入精简版的决策和待办")).toBeVisible();
    await page.getByText("待核对的原始引文（非纪要结论）").click();
    await expect(page.locator(".basic-minutes blockquote").first()).toHaveText(
      segment.text,
    );
    await expect(
      page.getByRole("button", { name: "导出纪要 Markdown" }),
    ).toHaveCount(0);
    await page
      .locator(".basic-minutes > details > summary")
      .filter({ hasText: "基础版纪要" })
      .click();
    await expect(
      page.getByText("安排验证", { exact: true }).last(),
    ).toBeVisible();
  } finally {
    await app.close();
  }
});

test("pending minutes link to additional transcript evidence and keep the original claim separate", async () => {
  const directory = mkdtempSync(join(tmpdir(), "minutes-review-"));
  const store = new Store(join(directory, "library", "library.sqlite"));
  const { id } = store.createMeeting("复核纪要测试", null);
  const segments = ["时限大概四五天。", "还需要核对具体时限。"].map(
    (text, i) => ({
      id: randomUUID(),
      text,
      speaker: "speaker-1",
      start: i * 5,
      end: i * 5 + 4,
    }),
  );
  const meeting = store.saveTranscript(id, 0, segments, {});
  const snapshot = store.snapshot(meeting);
  const analysisId = randomUUID(),
    created = new Date().toISOString();
  const point = { text: "讨论了时限，天数待确认。", sourceIndices: [0] };
  const evidence = (i: number) => [
    { segmentId: segments[i].id, quote: segments[i].text },
  ];
  meeting.analyses.push({
    id: analysisId,
    created,
    version: meeting.version,
    snapshot,
    raw: "[]",
    editedNotes: null,
    claims: [
      {
        kind: "topic",
        text: "时限为四天",
        owner: null,
        due: null,
        targetId: null,
        change: "new",
        evidence: evidence(0),
      },
    ],
    minutes: [
      {
        id: randomUUID(),
        analysisId,
        jobId: randomUUID(),
        created,
        template: snapshot.template,
        language: {
          requested: "zh-CN",
          locale: "zh-CN",
          labels: reportLabels["zh-CN"],
        },
        additionalRequirements: "",
        auditIds: [],
        content: {
          overview: [point],
          sections: [{ title: "进展", items: [point], children: [] }],
        },
        resolutions: [
          {
            status: "pending",
            sourceIndex: 0,
            text: point.text,
            evidence: evidence(1),
          },
        ],
      },
    ],
  });
  store.put("meetings", meeting);
  store.close();
  const app = await electron.launch({
    args: [".", "--lang=zh-CN"],
    env: { ...process.env, MEETING_DATA_DIR: directory },
  });
  try {
    const page = await app.firstWindow();
    await page.locator(".meeting-row").click();
    const review = page.locator('.minutes-panel [role="status"]');
    await expect(review).toContainText("已完成，有 1 项待确认");
    await expect(
      review.getByText("时限为四天", { exact: false }),
    ).not.toBeVisible();
    await review.locator(".evidence button").nth(1).click();
    await expect(page.locator(".historical-citation")).toContainText(
      segments[1].text,
    );
    await review.getByText("原始详细分析").click();
    await expect(
      review.getByText("时限为四天", { exact: false }),
    ).toBeVisible();
  } finally {
    await app.close();
  }
});

test("minutes default view, retry, template regeneration, evidence, history and short export", async () => {
  const directory = mkdtempSync(join(tmpdir(), "minutes-ui-"));
  let failures = 3;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    const data = JSON.parse(JSON.parse(body).messages[1].content);
    if (data.minutesTask === "support" && failures > 0) {
      failures--;
      res.writeHead(503).end("synthetic temporary failure");
      return;
    }
    const result = minutesFixture(data)!;
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        choices: [{ finish_reason: "stop", message: { content: result.raw } }],
      }),
    );
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  writeFileSync(
    join(directory, "settings.json"),
    JSON.stringify({
      asrUrl: "http://localhost",
      baseUrl: `http://127.0.0.1:${(server.address() as any).port}`,
      model: "synthetic-fixture",
      contextBudget: 32000,
      consent: true,
      uiLanguage: "zh-CN",
    }),
  );
  const store = new Store(join(directory, "library", "library.sqlite"));
  const created = store.createMeeting("全场纪要交互测试", null);
  store.saveTranscript(
    created.id,
    0,
    [
      {
        id: randomUUID(),
        start: 0,
        end: 4,
        speaker: "speaker-1",
        text: "我下周完成接口验证。",
      },
    ],
    { "speaker-1": "张三" },
  );
  const meeting = store.get<Meeting>("meetings", created.id);
  const analysis: Analysis = {
    id: randomUUID(),
    version: meeting.version,
    created: new Date().toISOString(),
    raw: "[]",
    editedNotes: null,
    snapshot: store.snapshot(meeting),
    language: {
      requested: "zh-CN",
      locale: "zh-CN",
      labels: reportLabels["zh-CN"],
    },
    claims: [
      {
        kind: "todo",
        text: "完成接口验证。",
        owner: "张三",
        due: null,
        targetId: null,
        change: "new",
        evidence: [
          {
            segmentId: meeting.segments[0].id,
            quote: meeting.segments[0].text,
          },
        ],
      },
    ],
  };
  meeting.analyses.push(analysis);
  store.put("meetings", meeting);
  store.close();
  const app = await electron.launch({
    args: [".", "--lang=zh-CN"],
    env: { ...process.env, MEETING_DATA_DIR: directory },
  });
  try {
    const page = await app.firstWindow();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.locator(".meeting-row").click();
    await expect(
      page.getByRole("button", { name: "会议纪要", exact: true }),
    ).toHaveAttribute("aria-pressed", "true");
    await page
      .getByRole("button", { name: "生成全场纪要", exact: true })
      .click();
    await expect(page.locator(".job.failed")).toContainText("503", {
      timeout: 15000,
    });
    expect(failures).toBe(0);
    await expect(page.locator(".basic-minutes")).toContainText("完成接口验证");
    await page
      .locator(".job.failed")
      .getByRole("button", { name: "重试" })
      .click();
    await expect(page.locator(".minutes-overview")).toContainText(
      "完成接口验证",
    );
    await expect(page.locator(".minutes-evidence").first()).not.toHaveAttribute(
      "open",
      "",
    );
    await page.locator(".minutes-evidence summary").first().click();
    await page
      .locator(".minutes-evidence[open] .evidence button")
      .first()
      .click();
    await expect(page.locator(".historical-citation")).toContainText(
      "我下周完成接口验证。",
    );
    await page.locator(".minutes-evidence summary").first().click();
    await page.locator(".minutes-settings summary").click();
    await page.getByLabel("纪要模板", { exact: true }).selectOption("weekly");
    await page
      .getByRole("button", { name: "重新提炼纪要", exact: true })
      .click();
    await expect(
      page.getByLabel("纪要版本", { exact: true }).locator("option"),
    ).toHaveCount(2);
    await expect(
      page
        .locator(".minutes-panel")
        .getByRole("heading", { name: "张三", exact: true }),
    ).toBeVisible();
    await expect(
      page
        .locator(".minutes-panel")
        .getByRole("heading", { name: "下周计划", exact: true }),
    ).toBeVisible();
    const state = await page.evaluate(() =>
      (window as any).meeting.invoke({ op: "state" }),
    );
    const saved = state.meetings.find(
      (m: Meeting) => m.id === meeting.id,
    ).analyses;
    expect(saved).toHaveLength(1);
    expect(saved[0].claims).toEqual(analysis.claims);
    await page
      .getByLabel("纪要版本", { exact: true })
      .selectOption({ index: 0 });
    await expect(
      page
        .locator(".minutes-panel")
        .getByRole("heading", { name: "后续待办", exact: true }),
    ).toBeVisible();
    const destination = join(directory, "minutes.md");
    await app.evaluate(({ dialog }, filePath) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath });
    }, destination);
    await page
      .getByRole("button", { name: "导出纪要 Markdown", exact: true })
      .click();
    await expect.poll(() => existsSync(destination)).toBe(true);
    expect(readFileSync(destination, "utf8")).toContain("后续待办");
    expect(readFileSync(destination, "utf8")).not.toContain('<a id="s-');
    await page.screenshot({ path: "test-results/minutes-overview.png" });
    await page.evaluate(async () => {
      const api = (window as any).meeting,
        state = await api.invoke({ op: "state" });
      await api.invoke({
        op: "settings.save",
        settings: { ...state.settings, uiLanguage: "en" },
      });
    });
    await expect(
      page.getByRole("button", { name: "Detailed analysis", exact: true }),
    ).toBeVisible();
    await page.setViewportSize({ width: 1100, height: 850 });
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth + 1,
      ),
    ).toBe(true);
    await page.screenshot({ path: "test-results/minutes-overview-en.png" });
    expect(errors).toEqual([]);
  } finally {
    await app.close();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("re-analyzing a legacy mixed recording creates current minutes and preserves the old report", async () => {
  const directory = mkdtempSync(join(tmpdir(), "minutes-reanalyze-"));
  const store = new Store(join(directory, "library", "library.sqlite"));
  const created = store.createMeeting("样品评审", null);
  const segment = {
    id: randomUUID(),
    start: 0,
    end: 8,
    speaker: "speaker-1",
    text: "下周复核样品容量。",
  };
  const meeting = store.saveTranscript(created.id, 0, [segment], {});
  const frame: VisualFrame = {
    id: randomUUID(),
    file: `${randomUUID()}.jpg`,
    start: 2,
    end: 8,
    title: "私人对话",
    text: "相册上传进度 73%",
    excluded: false,
    uncertain: "",
    model: "fixture",
    contentType: "content",
    parameters: [],
  };
  meeting.audio = `${meeting.id}.mp4`;
  meeting.mediaType = "video";
  meeting.video = {
    hasAudio: true,
    width: 640,
    height: 480,
    duration: 8,
    revision: 1,
    extracted: true,
    frames: [frame],
  };
  const old: Analysis = {
    id: randomUUID(),
    version: meeting.version,
    created: new Date().toISOString(),
    mode: "visual",
    snapshot: store.snapshot(meeting),
    visual: { revision: 1, frames: [frame] },
    raw: "[]",
    editedNotes: null,
    claims: [
      {
        text: frame.text,
        kind: "summary",
        owner: null,
        due: null,
        change: "new",
        targetId: null,
        evidence: [{ frameId: frame.id, quote: frame.text }],
      },
    ],
  };
  const oldPoint = { text: frame.text, sourceIndices: [0] };
  old.minutes = [
    {
      id: randomUUID(),
      analysisId: old.id,
      jobId: randomUUID(),
      created: old.created,
      language: {
        requested: "zh-CN",
        locale: "zh-CN",
        labels: reportLabels["zh-CN"],
      },
      template: old.snapshot!.template,
      additionalRequirements: "",
      auditIds: [],
      content: {
        overview: [oldPoint],
        sections: [{ title: "会议讨论", children: [], items: [oldPoint] }],
      },
    },
  ];
  meeting.analyses = [old];
  store.put("meetings", meeting);
  store.close();
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    const content = JSON.parse(body).messages[1].content;
    const data = JSON.parse(Array.isArray(content) ? content[0].text : content);
    if (languageHttpFixture(data, res)) return;
    let value;
    if (data.proposedClaims)
      value = { reviews: [{ index: 0, supported: true, reason: "发言原文" }] };
    else if (data.sections) value = { supported: true };
    else if (data.claims)
      value = {
        sections: [{ title: "样品复核", claimIndices: [0], children: [] }],
      };
    else if (data.frames) value = { claims: [] };
    else
      value = {
        claims: [
          {
            kind: "todo",
            text: segment.text,
            owner: null,
            due: null,
            change: "new",
            targetId: null,
            evidence: [{ segmentId: segment.id, sourceId: "speech:0" }],
          },
        ],
      };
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
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  writeFileSync(
    join(directory, "settings.json"),
    JSON.stringify({
      asrUrl: "http://localhost",
      baseUrl: `http://127.0.0.1:${(server.address() as any).port}`,
      model: "fixture",
      contextBudget: 65536,
      consent: true,
      visualConsent: true,
      uiLanguage: "zh-CN",
    }),
  );
  const app = await electron.launch({
    args: [".", "--lang=zh-CN"],
    env: { ...process.env, MEETING_DATA_DIR: directory },
  });
  try {
    const page = await app.firstWindow();
    await page.locator(".meeting-row").click();
    const overview = page.locator(".minutes-overview");
    await expect(overview).toContainText(frame.text);
    const regenerate = page.getByRole("button", {
      name: "按会议主题重新分析",
      exact: true,
    });
    await regenerate.click();
    await expect(overview).toContainText(segment.text);
    await expect(overview).not.toContainText(frame.text);
    await expect(regenerate).toHaveCount(0);
    const saved: Analysis[] = await page.evaluate(async (id) => {
      const state = await (window as any).meeting.invoke({ op: "state" });
      return state.meetings.find((m: Meeting) => m.id === id).analyses;
    }, meeting.id);
    expect(saved).toHaveLength(2);
    // state omits analyses[].raw; the old report is otherwise unchanged.
    const { raw, ...oldReport } = old;
    expect(saved[0]).toEqual(oldReport);
    expect(saved[1].minutes).toHaveLength(1);
    const versions = page.getByLabel("分析版本", { exact: true });
    await expect(versions).toHaveValue(saved[1].id);
    await versions.selectOption(old.id);
    await expect(overview).toContainText(frame.text);
  } finally {
    await app.close();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});
