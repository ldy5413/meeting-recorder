import { test, expect, _electron as electron } from "@playwright/test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("a minimized recorder can continue, cancel on speech and then save an unattended recording", async ({}, info) => {
  test.setTimeout(110000);
  const dir = mkdtempSync(join(tmpdir(), "meeting-recording-guard-"));
  const app = await electron.launch({
    args: [".", "--lang=zh-CN", "--use-fake-device-for-media-stream"],
    env: { ...process.env, MEETING_DATA_DIR: dir },
  });
  try {
    const page = await app.firstWindow();
    await page.getByRole("button", { name: "服务与备份" }).click();
    await page.getByRole("button", { name: "外观", exact: true }).click();
    await page.getByRole("radio", { name: "松林青" }).check();
    await page.getByRole("button", { name: "录制与防忘停" }).click();
    const quiet = page.getByLabel("无人讲话时长");
    const countdown = page.getByLabel("无人讲话倒计时");
    await expect(quiet).toHaveValue("5");
    await expect(countdown).toHaveValue("60");
    await quiet.selectOption("1");
    await countdown.selectOption("15");
    await expect(countdown).toHaveValue("15");
    await page.screenshot({ path: info.outputPath("settings.png") });
    await page.reload();
    await page
      .getByRole("button", { name: "＋ 新建会议", exact: true })
      .click();
    await page.getByPlaceholder("例如：产品周会 · 第 36 周").fill("合成音轨");
    await page.getByRole("button", { name: "创建会议", exact: true }).click();
    await page.getByRole("button", { name: /开始录音/ }).click();
    const system = page.getByLabel("同时录制系统声音");
    const auto = page.getByLabel("本次允许自动结束并保存");
    await system.uncheck();
    await expect(auto).not.toBeChecked();
    await system.check();
    await expect(auto).toBeChecked();
    await expect(page.locator(".guard-preview")).toContainText("连续 1 分钟");

    // Speed up only the UI's monotonic clock. The audio worklets, WebRTC
    // classifier, native window, disk writes and IPC run at their real rates.
    await page.evaluate(async () => {
      const now = performance.now.bind(performance);
      const start = now();
      performance.now = () => start + (now() - start) * 4;
      const context = new AudioContext({ sampleRate: 48000 });
      const source = (system: boolean) => {
        const output = context.createMediaStreamDestination();
        const gain = context.createGain();
        gain.gain.value = 0;
        const tone = context.createOscillator();
        tone.type = "sawtooth";
        tone.frequency.value = 170;
        tone.connect(gain).connect(output);
        tone.start();
        if (system)
          window.addEventListener("synthetic-speech", () => {
            const t = context.currentTime;
            gain.gain.setValueAtTime(0.3, t);
            tone.frequency.linearRampToValueAtTime(280, t + 0.4);
            gain.gain.setValueAtTime(0, t + 0.45);
          });
        return output.stream;
      };
      navigator.mediaDevices.getUserMedia = async () => source(false);
      navigator.mediaDevices.getDisplayMedia = async () => source(true);
      await context.resume();
    });
    const overlay = app.waitForEvent("window");
    await page.getByRole("button", { name: "● 开始录音", exact: true }).click();
    const floating = await overlay;
    await floating.locator('[data-action="pause"]').click();
    await expect(page.locator(".record-banner")).toContainText("录制已暂停");
    await expect(floating.locator("html")).toHaveAttribute(
      "data-theme",
      "forest",
    );
    await page.getByRole("button", { name: "切换主题" }).click();
    await page.getByRole("radio", { name: "星夜" }).check();
    await expect(floating.locator("html")).toHaveCSS("color-scheme", "dark");
    await floating.locator('[data-action="resume"]').click();
    await expect(page.locator(".record-banner")).toContainText("正在录音");
    const main = await app.browserWindow(page);
    await main.evaluate((win) => win.minimize());
    const remaining = floating.locator(
      'body[data-reminder="silence"] #remaining',
    );
    const prompt = () =>
      expect(remaining).toContainText("秒后自动结束并保存", { timeout: 28000 });
    await prompt();
    await floating.screenshot({ path: info.outputPath("reminder.png") });
    await floating.locator('[data-action="continue"]').click();
    await expect(floating.locator("body")).toHaveAttribute("data-reminder", "");
    await prompt();
    await page.evaluate(() =>
      window.dispatchEvent(new Event("synthetic-speech")),
    );
    await expect(floating.locator("body")).toHaveAttribute(
      "data-reminder",
      "",
      { timeout: 2500 },
    );
    await prompt();
    await expect.poll(() => floating.isClosed(), { timeout: 9000 }).toBe(true);
    await main.evaluate((win) => win.restore());
    await expect(page.locator(".record-banner")).toHaveCount(0);
    await expect(page.getByText(/已在倒计时结束后自动保存/)).toBeVisible();
    const { meetings, jobs } = await page.evaluate(() =>
      window.meeting.invoke({ op: "state" }),
    );
    expect(jobs).toHaveLength(0);
    const meeting = meetings[0];
    expect(meeting.status).toBe("ready");
    const wav = readFileSync(join(dir, "library", "audio", meeting.audio));
    expect(wav.length).toBeGreaterThan(96044);
    expect(wav.readUInt32LE(40)).toBe(wav.length - 44);
  } finally {
    await app
      .evaluate(({ dialog }) => {
        dialog.showMessageBox = async () => ({
          response: 1,
          checkboxChecked: false,
        });
      })
      .catch(() => {});
    await app.close();
  }
});
