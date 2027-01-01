import { test, expect, _electron as electron } from "@playwright/test";
import { createServer } from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Store } from "../../electron/store";
import { ambientDefaults } from "../../shared/ambient";

test("brief idle stays in details; capture errors are grouped by day only in settings", async () => {
  const root = mkdtempSync(join(tmpdir(), "ambient-diagnostics-"));
  const store = new Store(join(root, "library", "library.sqlite"));
  const { id: sessionId } = store.createAmbientSession(ambientDefaults);
  const at = (minute: number) => {
    const d = new Date();
    d.setHours(13, minute, 0, 0);
    return d.toISOString();
  };
  for (const [start, end, app] of [
    [31, 48, "Code"],
    [48, 50, "Code"],
    [56, 60, "Chrome"],
  ] as const)
    store.putAmbientClip({
      id: randomUUID(),
      sessionId,
      startedAt: at(start),
      endedAt: at(end),
      sequence: start,
      retained: false,
      bytes: 1,
      file: `${sessionId}-${start}.webm`,
      vad: "unknown",
      activity: { app, call: false, idleSeconds: 0 },
    });
  for (const [minute, kind, detail] of [
    [40, "error", "截图失败"],
    [48, "error", "截图失败"],
    [50, "idle"],
    [52, "error", "设备变化"],
    [56, "resume"],
  ] as const)
    store.putAmbientEvent({
      id: randomUUID(),
      sessionId,
      at: at(minute),
      kind,
      detail,
    });
  store.finishAmbientSession(sessionId);
  store.close();
  writeFileSync(
    join(root, "settings.json"),
    JSON.stringify({ uiLanguage: "zh-CN" }),
  );
  const app = await electron.launch({
    args: ["."],
    env: { ...process.env, MEETING_DATA_DIR: root },
  });
  try {
    const page = await app.firstWindow();
    await page.getByRole("button", { name: "全天工作台" }).click();
    const card = page.locator(".day-event");
    await expect(card).toHaveCount(1);
    await expect(card).toContainText("29 分钟");
    await expect(card).toContainText("3 条明细");
    const overview = await page.evaluate(
      async () =>
        (
          await window.meeting.invoke({
            op: "ambient.timeline.get",
            date: new Date().toLocaleDateString("sv-SE"),
          })
        ).overview,
    );
    expect(overview.workSeconds).toBe(23 * 60);
    expect(overview.pausedSeconds).toBe(6 * 60);
    await card.screenshot({ path: test.info().outputPath("merged.png") });
    await expect(page.locator(".ambient-workspace")).not.toContainText(
      "采集异常",
    );
    await card.click();
    await expect(page.locator(".day-card")).toHaveCount(3);
    await expect(page.locator(".day-card").nth(1)).toContainText("空闲");
    await expect(page.locator(".day-card").nth(1)).toContainText("6 分钟");
    await page.getByRole("button", { name: "采集设置" }).click();
    const errors = page.locator(".ambient-errors");
    await errors.locator("summary").click();
    await expect(errors).toContainText("共 3 次");
    await expect(errors).toContainText("截图失败 · 2 次");
    await expect(errors).toContainText("13:40:00 · 13:48:00");
    await expect(errors).toContainText("设备变化 · 1 次");
    await expect(errors).toContainText("13:52:00");
    await errors.screenshot({
      path: test.info().outputPath("diagnostics.png"),
    });
    await errors.getByLabel("日期").fill("2001-02-03");
    await expect(errors).toContainText("当天没有采集异常");
    await expect(errors).not.toContainText("截图失败");
  } finally {
    await app.close();
  }
});

test("event overview opens scoped calendar details, restores focus and generates summaries only on request", async () => {
  const root = mkdtempSync(join(tmpdir(), "ambient-events-"));
  const store = new Store(join(root, "library", "library.sqlite"));
  const session = store.createAmbientSession(ambientDefaults);
  const at = (minutes: number) => {
    const d = new Date();
    d.setHours(9, minutes, 0, 0);
    return d.toISOString();
  };
  const rows: [number, number, string, string][] = [
    [0, 3, "WeChat", "团队消息"],
    [3, 6, "Outlook", "收件箱"],
    [6, 9, "Calendar", "本周日程"],
    [9, 12, "Chrome", "日程提醒"],
    [12, 15, "Notion", "备忘录"],
    [15, 65, "Code", "calendar.ts - Atlas - Visual Studio Code"],
    [65, 70, "Chrome", "日历控件文档"],
    [70, 135, "Code", "app.ts - Atlas - Visual Studio Code"],
    [135, 180, "Teams", "版本评审"],
  ];
  for (const [start, end, app, title] of rows)
    store.putAmbientClip({
      id: randomUUID(),
      sessionId: session.id,
      startedAt: at(start),
      endedAt: at(end),
      sequence: start,
      retained: false,
      bytes: 1,
      file: `${session.id}-${start}.webm`,
      vad: "unknown",
      activity: { app, title, call: app === "Teams", idleSeconds: 0 },
    });
  store.finishAmbientSession(session.id);
  store.close();
  const calls: string[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    calls.push(body);
    const { events } = JSON.parse(JSON.parse(body).messages[1].content);
    const content = JSON.stringify({
      events: events.map(
        ({ id, windows }: { id: number; windows: string[] }) => ({
          id,
          title: ["查看消息与日程", "开发 Atlas 日历组件", "参加版本评审"][id],
          text: [
            "查看团队消息、收件箱和本周日程。",
            "在编辑器中查看 app.ts 和 calendar.ts，期间查阅日历控件文档。",
            "在通话中查看版本评审相关内容。",
          ][id],
          quote: windows[0],
        }),
      ),
    });
    res.end(
      JSON.stringify({
        choices: [{ finish_reason: "stop", message: { content } }],
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  writeFileSync(
    join(root, "settings.json"),
    JSON.stringify({
      uiLanguage: "zh-CN",
      consent: true,
      model: "fixture",
      baseUrl: `http://127.0.0.1:${(server.address() as any).port}`,
      ambient: { captureWindowTitles: true, shareEventTitles: true },
    }),
  );
  const app = await electron.launch({
    args: ["."],
    env: { ...process.env, MEETING_DATA_DIR: root },
  });
  try {
    const page = await app.firstWindow();
    await page.getByRole("button", { name: "全天工作台" }).click();
    const cards = page.locator(".day-event");
    await expect(cards).toHaveCount(3);
    await expect(cards.nth(1)).toContainText("Atlas");
    expect(calls).toHaveLength(0);
    await page.screenshot({ path: test.info().outputPath("overview.png") });
    await cards.first().click();
    await expect(page.locator(".day-card")).toHaveCount(5);
    await page.locator(".day-card").nth(1).click();
    await expect(page.locator(".day-detail")).toContainText("收件箱");
    await page.screenshot({ path: test.info().outputPath("detail.png") });
    await page.locator("#day-back").click();
    await expect(cards.first()).toBeFocused();
    await page.getByRole("button", { name: "生成事件摘要" }).click();
    await expect(cards.nth(1)).toContainText("开发 Atlas 日历组件");
    await expect(cards.nth(1)).toContainText("查阅日历控件文档");
    await page.screenshot({ path: test.info().outputPath("summary.png") });
    await cards.nth(1).click();
    await expect(page.locator(".day-card")).toHaveCount(3);
    await page.getByRole("button", { name: "按时段补建会议" }).click();
    await expect(page.getByLabel("开始时间")).toHaveValue(/T09:15/);
    await expect(page.getByLabel("结束时间")).toHaveValue(/T11:15/);
    await expect(page.getByRole("dialog")).toContainText(
      "所选时段没有可用音频",
    );
    await page.keyboard.press("Escape");
    await page.locator("#day-back").click();
    await page.getByRole("button", { name: "刷新", exact: true }).click();
    await expect(
      page.getByRole("button", { name: "事件摘要已更新" }),
    ).toBeDisabled();
    expect(calls).toHaveLength(1);
    await page.getByRole("button", { name: "前一天" }).click();
    await expect(cards).toHaveCount(0);
    await page.getByRole("button", { name: "今天", exact: true }).click();
    await expect(cards.nth(1)).toContainText("开发 Atlas 日历组件");
  } finally {
    await app.close();
    server.close();
  }
});
