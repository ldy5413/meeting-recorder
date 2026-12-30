import { expect, test, _electron as electron } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../../electron/store";
import { mediaCommand } from "../../electron/video";
import { ambientDefaults } from "../../shared/ambient";
import { languageHttpFixture } from "../language-fixture";

test("select a range, preview saved media and analyze the archived audio and screenshots", async () => {
  const root = mkdtempSync(join(tmpdir(), "meeting-range-e2e-"));
  const store = new Store(join(root, "library", "library.sqlite"));
  const sessionId = store.createAmbientSession(ambientDefaults).id;
  const project = store.createProject("Sample");
  const date = new Date().toLocaleDateString("sv-SE");
  const at = (second: number) =>
    new Date(`${date}T09:00:${String(second).padStart(2, "0")}`).toISOString();
  const dir = (kind: string) =>
    join(root, "library", "ambient", kind, sessionId);
  mkdirSync(dir("audio"), { recursive: true });
  mkdirSync(dir("frames"), { recursive: true });
  const audio = `${sessionId}-0.webm`,
    image = `${sessionId}-${randomUUID()}.jpg`;
  await mediaCommand("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "sine=d=30",
    "-c:a",
    "libopus",
    join(dir("audio"), audio),
  ]);
  await mediaCommand("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "testsrc=size=320x180",
    "-frames:v",
    "1",
    join(dir("frames"), image),
  ]);
  store.putAmbientClip({
    id: randomUUID(),
    sessionId,
    file: audio,
    startedAt: at(0),
    endedAt: at(30),
    sequence: 0,
    retained: false,
    bytes: statSync(join(dir("audio"), audio)).size,
    vad: "speech",
    activity: { call: true, idleSeconds: 0 },
  });
  store.putAmbientFrame({
    id: randomUUID(),
    sessionId,
    file: image,
    capturedAt: at(10),
    displayName: "Fixture",
    displayId: "1",
    width: 320,
    height: 180,
    excluded: false,
    changed: true,
  });
  const candidateId = randomUUID();
  store.putAmbientCandidate({
    id: candidateId,
    sessionId,
    startedAt: at(5),
    endedAt: at(25),
    status: "ended",
    signals: ["call"],
    confirmedAt: null,
    meetingId: null,
    bufferStart: null,
    bufferEnd: null,
  });
  store.finishAmbientSession(sessionId);
  store.close();
  const remoteId = randomUUID();
  let uploads = 0,
    images = 0;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/jobs") {
      uploads++;
      return res.end(JSON.stringify({ id: remoteId }));
    }
    if (req.url === `/jobs/${remoteId}`)
      return res.end(
        JSON.stringify({
          status: "complete",
          segments: [
            {
              id: randomUUID(),
              speaker: "S1",
              text: "讨论测试。",
              start: 1,
              end: 7,
            },
          ],
        }),
      );
    const content = JSON.parse(body).messages[1].content;
    const input = JSON.parse(
      Array.isArray(content) ? content[0].text : content,
    );
    if (languageHttpFixture(input, res)) return;
    if (input.frameId && content[1]?.image_url) images++;
    const value = input.frameId
      ? {
          contentType: "content",
          title: "Sample",
          text: "Sample frame",
          uncertain: "",
          parameters: [],
        }
      : { claims: [] };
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
    join(root, "settings.json"),
    JSON.stringify({
      uiLanguage: "zh-CN",
      asrMode: "remote",
      consent: true,
      visualConsent: true,
      asrUrl: url,
      baseUrl: url,
      model: "fixture",
    }),
  );
  const app = await electron.launch({
    args: ["."],
    env: { ...process.env, MEETING_DATA_DIR: root },
  });
  try {
    const page = await app.firstWindow();
    await page.getByRole("button", { name: "全天工作台" }).click();
    await page.getByRole("button", { name: "按时段补建会议" }).click();
    const dialog = page.getByRole("dialog");
    const track = (await dialog.locator(".range-track").boundingBox())!;
    await page.mouse.move(track.x + track.width * 0.8, track.y + 8);
    await page.mouse.down();
    await page.mouse.move(track.x + track.width * 0.1, track.y + 8, {
      steps: 4,
    });
    await page.mouse.up();
    await expect(dialog.getByLabel("开始时间")).toHaveValue(`${date}T09:00:03`);
    await dialog.getByLabel("开始时间").fill(`${date}T09:00:05`);
    await dialog.getByLabel("结束时间").fill(`${date}T09:00:35`);
    await expect(dialog).toContainText("录音缺口");
    await dialog.getByText("预览素材").click();
    await expect
      .poll(() =>
        dialog
          .locator("img")
          .evaluate((img: HTMLImageElement) => img.naturalWidth),
      )
      .toBe(320);
    await dialog.locator("audio").evaluate(async (a: HTMLAudioElement) => {
      await a.play();
      a.pause();
    });
    await dialog.getByLabel("会议名称").fill("补建测试");
    await dialog.getByLabel("所属项目").selectOption(project.id);
    await expect(dialog.getByLabel("创建后")).toHaveValue("save");
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].setSize(800, 640),
    );
    await expect
      .poll(() => dialog.evaluate((el) => el.scrollWidth <= el.clientWidth))
      .toBe(true);
    await expect(
      dialog.getByRole("button", { name: "创建会议", exact: true }),
    ).toBeInViewport();
    await page.screenshot({ path: test.info().outputPath("range.png") });
    await dialog.getByLabel("创建后").selectOption("analyze");
    const visual = dialog.getByLabel("发送所选时段的截图用于分析");
    await expect(visual).not.toBeChecked();
    await visual.check();
    expect(uploads + images).toBe(0);
    await dialog.getByRole("button", { name: "创建并分析" }).click();
    await expect(page.locator(".player audio")).toBeVisible();
    await expect(page.locator("video")).toHaveCount(0);
    const state = () =>
      page.evaluate(() => (window as any).meeting.invoke({ op: "state" }));
    await expect
      .poll(
        async () => {
          const job = (await state()).jobs.find(
            (j: any) => j.kind === "analyze",
          );
          return job?.error || job?.status;
        },
        { timeout: 15000 },
      )
      .toBe("complete");
    const [m] = (await state()).meetings;
    expect(m.projectId).toBe(project.id);
    expect(m.occurredAt).toBe(at(5));
    expect(m.segments).toHaveLength(1);
    expect(m.analyses[0].visual.frames[0].start).toBe(5);
    expect(uploads).toBe(1);
    expect(images).toBe(1);
    await page.getByRole("button", { name: "关键画面", exact: true }).click();
    await expect(page.locator(".visual-preview")).toBeVisible();
    await expect(page.getByText(/补充当前画面/)).toHaveCount(0);
    await page.getByRole("button", { name: /从此处播放/ }).click();
    await expect
      .poll(() =>
        page
          .locator(".player audio")
          .evaluate((a: HTMLAudioElement) => a.currentTime),
      )
      .toBeGreaterThanOrEqual(5);
    await page.getByRole("button", { name: /生成分析/ }).click();
    await expect(page.getByLabel("结合关键画面生成纪要")).not.toBeChecked();
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "全天工作台" }).click();
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].setSize(1360, 960),
    );
    await page
      .getByRole("button", { name: "从候选补建会议", exact: true })
      .click();
    await expect(dialog.getByLabel("开始时间")).toHaveValue(`${date}T09:00:05`);
    await page.keyboard.press("Escape");
    await page.locator(".day-event").first().click();
    const candidate = page.locator('.day-scale button[data-tone="candidate"]');
    await page.screenshot({ path: test.info().outputPath("timeline.png") });
    await candidate.press("Enter");
    await expect(dialog.getByLabel("开始时间")).toHaveValue(`${date}T09:00:05`);
    await expect(dialog.getByLabel("结束时间")).toHaveValue(`${date}T09:00:25`);
    await dialog.getByLabel("提前开始").selectOption("1");
    await dialog.getByLabel("延后结束").selectOption("3");
    await expect(dialog.getByLabel("开始时间")).toHaveValue(`${date}T08:59:05`);
    await expect(dialog.getByLabel("结束时间")).toHaveValue(`${date}T09:03:25`);
    await expect(dialog).toContainText("录音缺口");
    await page.screenshot({ path: test.info().outputPath("candidate.png") });
    await dialog.getByRole("button", { name: "创建会议", exact: true }).click();
    await expect(page.locator(".player audio")).toBeVisible();
    expect(
      (await state()).meetings.find(
        (item: any) => item.ambientSource?.candidateId === candidateId,
      ),
    ).toBeTruthy();
    await page.getByRole("button", { name: "全天工作台" }).click();
    await expect(page.locator(".candidate-notice")).toHaveCount(0);
    await page.locator(".day-event").first().click();
    await candidate.click();
    await expect(page.locator(".player audio")).toBeVisible();
    expect((await state()).meetings).toHaveLength(2);
  } finally {
    await app.close();
    server.close();
  }
});
