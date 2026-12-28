import { test, expect, _electron as electron } from "@playwright/test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ambientDefaults,
  type AmbientTimelineData,
} from "../../shared/ambient";

test("idle, exclusion, lock and sleep release ambient inputs and respect manual pause", async () => {
  test.skip(process.platform !== "win32", "Ambient capture requires Windows");
  const root = mkdtempSync(join(tmpdir(), "meeting-ambient-e2e-"));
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
    save();
    await invoke("ambient.start");
    await status("recording");
    await tracks(2);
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
    await invoke("ambient.pause");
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
