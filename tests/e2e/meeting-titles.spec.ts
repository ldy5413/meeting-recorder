import { test, expect, _electron as electron } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../../electron/store";
import type { Meeting } from "../../shared/types";

test("generate titles for the selected analysis, cancel, retry, edit and apply", async () => {
  const dir = mkdtempSync(join(tmpdir(), "meeting-titles-"));
  const calls: { points: string[]; avoid: string[] }[] = [];
  const first = ["接口评审与测试计划", "接口联调进展", "接口测试范围讨论"];
  const next = ["接口验证方案评审", "接口联调与测试安排", "接口测试进展回顾"];
  let release: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    const data = JSON.parse(JSON.parse(body).messages[1].content);
    const n = calls.push(data);
    if (n === 1) await wait;
    if (n === 2) return res.writeHead(503).end("synthetic failure");
    const titles =
      n === 1
        ? ["旧请求一", "旧请求二", "旧请求三"]
        : data.avoid.length
          ? next
          : first;
    res.end(
      JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ titles }) } }],
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  writeFileSync(
    join(dir, "settings.json"),
    JSON.stringify({
      asrUrl: "http://localhost",
      baseUrl: `http://127.0.0.1:${(server.address() as any).port}`,
      model: "synthetic-model",
      consent: true,
      uiLanguage: "zh-CN",
      contextBudget: 4096,
    }),
  );
  const store = new Store(join(dir, "library", "library.sqlite"));
  const empty = store.createMeeting("尚未分析", null);
  const meeting = store.createMeeting(
    "原始名称",
    store.createProject("联调").id,
  );
  for (const text of ["接口联调", "部署讨论"]) {
    meeting.analyses.push({
      id: randomUUID(),
      created: meeting.created,
      version: meeting.version,
      raw: "[]",
      editedNotes: null,
      claims: [
        {
          kind: "topic",
          text,
          owner: null,
          due: null,
          targetId: null,
          change: "new",
          evidence: [],
        },
      ],
    });
  }
  store.put("meetings", meeting);
  store.close();
  const app = await electron.launch({
    args: [".", "--lang=zh-CN"],
    env: { ...process.env, MEETING_DATA_DIR: dir },
  });
  try {
    const page = await app.firstWindow();
    await page.setViewportSize({ width: 1360, height: 900 });
    const library = page
      .locator(".sidebar")
      .getByRole("button", { name: /^会议库/ });
    const open = (name: string) =>
      page.locator(".meeting-row").filter({ hasText: name }).click();
    const generate = page.getByRole("button", { name: "✧ 生成标题" });
    const dialog = page.getByRole("dialog", { name: "生成会议标题" });
    const input = dialog.getByLabel("编辑标题");
    await open(empty.title);
    await expect(generate).toBeDisabled();
    await library.click();
    await open(meeting.title);
    await generate.click();
    await expect.poll(() => calls.length).toBe(1);
    expect(calls[0].points).toEqual(["topic: 部署讨论"]);
    await dialog.getByRole("button", { name: "取消" }).click();
    await expect(page.locator(".title-row h1")).toHaveText(meeting.title);
    await library.click();
    await open(empty.title);
    release!();
    await expect(page.locator(".title-row h1")).toHaveText(empty.title);
    await library.click();
    await open(meeting.title);
    await page
      .getByLabel("分析版本", { exact: true })
      .selectOption({ index: 0 });
    await generate.click();
    await expect(dialog.getByRole("alert")).toContainText("503");
    await dialog.getByRole("button", { name: "重试" }).click();
    await expect(input).toHaveValue(first[0]);
    expect(calls[2].points).toEqual(["topic: 接口联调"]);
    await expect(dialog.getByRole("radio")).toHaveCount(3);
    await dialog.getByRole("radio", { name: first[1] }).check();
    await expect(input).toHaveValue(first[1]);
    await dialog.getByRole("button", { name: "换一批" }).click();
    await expect(input).toHaveValue(next[0]);
    expect(calls[3].avoid).toEqual(first);
    await page.screenshot({ path: "test-results/meeting-titles.png" });
    const title = "接口验证方案评审与联调计划";
    await input.fill("  ");
    await expect(
      dialog.getByRole("button", { name: "应用标题" }),
    ).toBeDisabled();
    await input.fill(title);
    await dialog.getByRole("button", { name: "应用标题" }).click();
    await expect(page.locator(".title-row h1")).toHaveText(title);
    await library.click();
    await expect(
      page.locator(".meeting-row").filter({ hasText: title }),
    ).toBeVisible();
    const state = await page.evaluate(() =>
      window.meeting.invoke({ op: "state" }),
    );
    // state omits analyses[].raw; the stored meeting is otherwise unchanged.
    expect(state.meetings.find((m: Meeting) => m.id === meeting.id)).toEqual({
      ...meeting,
      title,
      analyses: meeting.analyses.map(({ raw, ...analysis }) => analysis),
    });
    expect(state.meetings.find((m: Meeting) => m.id === empty.id)).toEqual(
      empty,
    );
    expect(calls).toHaveLength(4);
  } finally {
    release!();
    await app.close();
    server.closeAllConnections();
    server.close();
  }
});
