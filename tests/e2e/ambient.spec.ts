import { test, expect, _electron as electron } from "@playwright/test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ambientDefaults,
  type AmbientTimelineData,
} from "../../shared/ambient";

test("remote meeting settings alone never opt ambient audio into uploads", async () => {
  const root = mkdtempSync(join(tmpdir(), "ambient-opt-in-"));
  const asrUrl = "http://127.0.0.1:8105";
  writeFileSync(
    join(root, "settings.json"),
    JSON.stringify({
      uiLanguage: "zh-CN",
      asrMode: "remote",
      asrProtocol: "openai",
      asrModel: "test-model",
      asrUrl,
      consent: true,
      ambient: { transcriptionEnabled: true },
    }),
  );
  const app = await electron.launch({
    args: ["."],
    env: { ...process.env, MEETING_DATA_DIR: root },
  });
  try {
    const page = await app.firstWindow();
    await page.getByRole("button", { name: "全天工作台" }).click();
    await page.getByRole("button", { name: "采集设置" }).click();
    const upload = page.getByRole("checkbox", {
      name: /自动上传到远程转写服务/,
    });
    await expect(upload).not.toBeChecked();
    await expect(page.locator(".ambient-settings")).toContainText(asrUrl);
    const target = () =>
      page.evaluate(
        async () =>
          (await window.meeting.invoke({ op: "state" })).settings.ambient
            ?.remoteAsrUrl,
      );
    await upload.check();
    await expect.poll(target).toBe(asrUrl);
    await expect(page.locator(".ambient-settings")).toContainText(
      "转写方式 · 外部转写服务",
    );
    await expect(page.getByText("高级选项 · 转写处理器")).toHaveCount(0);
    await upload.uncheck();
    await expect.poll(target).toBeUndefined();
    await expect(page.locator(".ambient-settings")).toContainText(
      "内置本地转写 (CPU)",
    );
  } finally {
    await app.close();
  }
});

test("idle, exclusion, lock and sleep release ambient inputs and respect manual pause", async () => {
  test.skip(process.platform !== "win32", "Ambient capture requires Windows");
  const root = mkdtempSync(join(tmpdir(), "meeting-ambient-e2e-"));
  writeFileSync(
    join(root, "settings.json"),
    // Keep the initial shift identical to save() below, including during business hours.
    JSON.stringify({
      uiLanguage: "zh-CN",
      ambient: {
        ...ambientDefaults,
        workdays: [0, 1, 2, 3, 4, 5, 6],
        workStart: "00:00",
        workEnd: "23:59",
      },
    }),
  );
  const app = await electron.launch({
    args: ["."],
    env: { ...process.env, MEETING_DATA_DIR: root },
  });
  try {
    const page = await app.firstWindow();
    await page.waitForSelector(".page-scroll");
    // Never enable the scheduler until synthetic inputs and screen sources are installed.
    await app.evaluate(({ powerMonitor, desktopCapturer, nativeImage }) => {
      const simulation = globalThis as any;
      simulation.idle = 0;
      powerMonitor.getSystemIdleTime = () => simulation.idle;
      powerMonitor.getSystemIdleState = () =>
        simulation.idle >= 300 ? "idle" : "active";
      desktopCapturer.getSources = async () => {
        if (simulation.holdFrame)
          await new Promise((resolve) => {
            simulation.releaseFrame = resolve;
          });
        return [
          {
            id: "screen:42:0",
            name: "Sample",
            display_id: "42",
            appIcon: nativeImage.createEmpty(),
            thumbnail: nativeImage.createFromBitmap(Buffer.alloc(16, 255), {
              width: 2,
              height: 2,
            }),
          },
        ];
      };
    });
    await page.evaluate(() => {
      const context = new AudioContext();
      const inputs: MediaStreamTrack[] = [];
      (window as any).liveInputs = () =>
        inputs.filter((track) => track.readyState === "live").length;
      const input = async () => {
        const dest = context.createMediaStreamDestination();
        const osc = context.createOscillator();
        osc.connect(dest);
        osc.start();
        inputs.push(...dest.stream.getTracks());
        return dest.stream;
      };
      navigator.mediaDevices.getUserMedia =
        navigator.mediaDevices.getDisplayMedia = input;
      if (
        navigator.mediaDevices.getUserMedia !== input ||
        navigator.mediaDevices.getDisplayMedia !== input
      )
        throw new Error("Cannot isolate test inputs");
    });
    const invoke = (op: string) =>
      page.evaluate((op) => (window as any).meeting.invoke({ op }), op);
    const status = (expected: string) =>
      expect
        .poll(async () => (await invoke("state")).ambient.status, {
          timeout: 8000,
        })
        .toBe(expected);
    const tracks = (n: number) =>
      expect
        .poll(() => page.evaluate(() => (window as any).liveInputs()))
        .toBe(n);
    const event = (name: string) =>
      app.evaluate(({ powerMonitor }, name) => {
        powerMonitor.emit(name);
      }, name);
    const save = (exclude = false) =>
      writeFileSync(
        join(root, "settings.json"),
        JSON.stringify({
          uiLanguage: "zh-CN",
          ambient: {
            ...ambientDefaults,
            enabled: true,
            consent: true,
            workdays: [0, 1, 2, 3, 4, 5, 6],
            workStart: "00:00",
            workEnd: "23:59",
            excludedWindows: exclude ? [{}] : [],
          },
        }),
      );
    await page.getByRole("button", { name: "全天工作台" }).click();
    await page.getByRole("button", { name: "开始采集", exact: true }).click();
    await tracks(0);
    await page.getByRole("button", { name: "允许并开始采集" }).click();
    await status("recording");
    save();
    await status("recording");
    await tracks(2);
    await app.evaluate(({ dialog }) => {
      dialog.showSaveDialog = dialog.showOpenDialog = async () => {
        throw new Error("Unexpected maintenance dialog");
      };
    });
    for (const op of ["backup", "restore"])
      await expect(invoke(op)).rejects.toThrow(/全天记录|all-day/i);
    await expect
      .poll(async () => (await invoke("ambient.summary")).screenshotCount)
      .toBe(1);
    await app.evaluate(() => {
      (globalThis as any).idle = 301;
    });
    await status("idle");
    await tracks(0);
    await expect
      .poll(async () => (await invoke("ambient.summary")).audioClipCount)
      .toBe(1);
    const first = await invoke("ambient.summary");
    await invoke("ambient.pause");
    await app.evaluate(() => {
      (globalThis as any).idle = 0;
    });
    await event("lock-screen");
    await event("unlock-screen");
    await status("paused");
    save(true);
    await invoke("ambient.resume");
    await status("excluded");
    await tracks(0);
    expect(await invoke("ambient.summary")).toEqual(first);
    await app.evaluate(() => {
      (globalThis as any).holdFrame = true;
    });
    save();
    await status("recording");
    await tracks(2);
    await expect
      .poll(() => app.evaluate(() => !!(globalThis as any).releaseFrame))
      .toBe(true);
    await event("lock-screen");
    await status("locked");
    await tracks(0);
    await app.evaluate(() => {
      (globalThis as any).holdFrame = false;
      (globalThis as any).releaseFrame();
    });
    expect(await invoke("ambient.summary")).toEqual(first);
    await app.evaluate(() => {
      (globalThis as any).holdFrame = true;
      (globalThis as any).releaseFrame = undefined;
    });
    await event("unlock-screen");
    await status("recording");
    await tracks(2);
    await expect
      .poll(() => app.evaluate(() => !!(globalThis as any).releaseFrame))
      .toBe(true);
    save(true);
    await app.evaluate(() => {
      (globalThis as any).holdFrame = false;
      (globalThis as any).releaseFrame();
    });
    await status("excluded");
    await tracks(0);
    expect(await invoke("ambient.summary")).toEqual(first);
    save();
    await status("recording");
    await tracks(2);
    await expect
      .poll(async () => (await invoke("ambient.summary")).screenshotCount)
      .toBe(2);
    await invoke("ambient.pause");
    await tracks(0);
    expect((await invoke("ambient.summary")).audioClipCount).toBe(1);
    const timeline: AmbientTimelineData = await page.evaluate(() =>
      (window as any).meeting.invoke({
        op: "ambient.timeline.get",
        date: new Date().toLocaleDateString("sv-SE"),
      }),
    );
    for (const { audio } of timeline.blocks)
      if (audio) {
        expect(audio.activity).toBeDefined();
        expect(audio.activity?.title).toBeUndefined();
      }
    await invoke("ambient.resume");
    await status("recording");
    const clip = timeline.blocks.find((block) => block.audio)!.audio!;
    const saved = await page.evaluate(
      async ({ start, end }) => {
        const invoke = (window as any).meeting.invoke;
        const { revision } = await invoke({
          op: "ambient.range.preview",
          start,
          end,
        });
        return invoke({
          op: "ambient.range.create",
          start,
          end,
          revision,
          title: "Test",
          projectId: null,
          includeFrames: false,
        });
      },
      { start: clip.startedAt, end: clip.endedAt },
    );
    expect(saved.status).toBe("ready");
    await status("recording");
    await tracks(2);
    expect((await invoke("ambient.summary")).sessionId).toBe(first.sessionId);
    const click = (name: string) =>
      page.getByRole("button", { name, exact: true }).click();
    const prepare = async () => {
      await click("＋ 新建会议");
      await page
        .getByPlaceholder("例如：产品周会 · 第 36 周")
        .fill("切换录音测试");
      await click("创建并准备录制");
      await page.getByLabel("同时录制系统声音").uncheck();
    };
    await prepare();
    await page.evaluate(() => {
      const input = navigator.mediaDevices.getUserMedia;
      navigator.mediaDevices.getUserMedia = async () => {
        navigator.mediaDevices.getUserMedia = input;
        throw new Error("模拟设备不可用");
      };
    });
    await click("● 开始录音");
    await expect(page.getByText("模拟设备不可用")).toBeVisible();
    await status("recording");
    await tracks(2);
    await click("测试音量");
    await expect(page.getByText("结束预览")).toBeVisible();
    await tracks(1);
    await status("paused");
    await click("结束预览");
    await status("recording");
    await tracks(2);
    // The simulated display has an audio track only. Reaching this error means
    // screen.select succeeded, and preview failure must return the devices.
    const mode = page.getByRole("combobox", { name: "录制内容" });
    await mode.selectOption("screen");
    await click("显示器 · Sample");
    await click("预览画面");
    await expect(page.getByText("未获得所选画面，请重新选择")).toBeVisible();
    await status("recording");
    await tracks(2);
    await mode.selectOption("audio");
    await click("● 开始录音");
    await expect(page.locator(".record-banner")).toContainText("正在录音");
    await tracks(1);
    await invoke("ambient.resume");
    await status("paused");
    await click("全天工作台");
    await expect(page.locator(".day-status")).toContainText(
      "会议结束后自动恢复",
    );
    await click("■ 结束并保存");
    await status("recording");
    await tracks(2);
    expect((await invoke("ambient.summary")).sessionId).toBe(first.sessionId);
    await click("暂停采集");
    await tracks(0);
    await prepare();
    await click("● 开始录音");
    await click("■ 结束并保存");
    await expect(page.locator(".record-banner")).toHaveCount(0);
    await status("paused");
    await tracks(0);
    await event("suspend");
    await status("off");
    await event("resume");
    // Allow a complete scheduler tick to exercise the stopped-shift guard.
    await page.waitForTimeout(16000);
    await status("off");
    await tracks(0);
  } finally {
    await app.close();
  }
});
