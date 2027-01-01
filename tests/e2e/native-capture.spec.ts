import { test, expect, _electron as electron } from "@playwright/test";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Store } from "../../electron/store";
import { ambientDefaults } from "../../shared/ambient";
import { execFileSync } from "node:child_process";

// Only the dedicated development launch uses synthetic PCM, no device or screen reads.
test("native worker hands off both inputs, survives window destruction and drains on quit", async ({}, testInfo) => {
  test.skip(process.platform !== "win32");
  const root = mkdtempSync(join(tmpdir(), "native-capture-"));
  writeFileSync(
    join(root, "settings.json"),
    JSON.stringify({
      uiLanguage: "zh-CN",
      ambient: {
        ...ambientDefaults,
        workdays: [],
        enabled: true,
        consent: true,
      },
    }),
  );
  const instance = await electron.launch({
    args: ["."],
    env: { ...process.env, MEETING_DATA_DIR: root, MEETING_NATIVE_TEST: "1" },
  });
  const child = instance.process();
  try {
    let page = await instance.firstWindow();
    await page.waitForSelector(".page-scroll");
    await page.getByRole("button", { name: "全天工作台" }).click();
    await instance.evaluate(({ powerMonitor }) => {
      powerMonitor.getSystemIdleTime = () => 0;
      powerMonitor.getSystemIdleState = () => "active";
    });
    const read = () =>
      page.evaluate(() => window.meeting.invoke({ op: "state" }));
    const summary = () =>
      page.evaluate(() => window.meeting.invoke({ op: "ambient.summary" }));
    await page.evaluate(() => window.meeting.invoke({ op: "ambient.start" }));
    await expect
      .poll(async () => (await read()).ambient?.status)
      .toBe("recording");
    const session = (await read()).ambient.sessionId;
    await expect(page.locator(".day-status")).toContainText("正在采集");
    const preview = await page.evaluate(async () => {
      const invoke = window.meeting.invoke;
      const library = await invoke({ op: "state", view: "library" });
      const settings = await invoke({
        op: "state",
        view: "capture-settings",
        revision: library.revision,
        summaryRevision: library.summaryRevision,
        loadView: true,
      });
      return {
        library: library.ambient.activeWindow,
        settings: settings.ambient.activeWindow?.process,
        reloaded: "meetings" in settings,
      };
    });
    expect(preview.library).toBeUndefined();
    expect(preview.settings).toBe("fixture");
    expect(preview.reloaded).toBe(false);
    // Simulate a busy Electron main process while the synthetic input runs.
    await instance.evaluate(() => {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000);
    });
    await page.waitForTimeout(300);
    expect((await read()).ambient.status).toBe("recording");
    expect((await read()).ambient.sessionId).toBe(session);
    await page.screenshot({
      path: testInfo.outputPath("synthetic.png"),
      animations: "disabled",
    });
    await page.waitForTimeout(500);
    await instance.evaluate(({ powerMonitor }) =>
      powerMonitor.emit("lock-screen"),
    );
    await expect.poll(async () => (await read()).ambient.status).toBe("locked");
    await instance.evaluate(({ powerMonitor }) =>
      powerMonitor.emit("unlock-screen"),
    );
    await expect
      .poll(async () => (await read()).ambient.status)
      .toBe("recording");
    expect((await summary()).audioClipCount).toBe(0);
    await page.waitForTimeout(450);
    const id = await page.evaluate(async () => {
      const invoke = window.meeting.invoke;
      await invoke({ op: "ambient.meeting", active: true });
      const token = await invoke({
        op: "record.input.prepare",
        screen: false,
        deviceId: "",
        system: true,
        microphone: true,
      });
      if (!token) throw new Error("Expected a synthetic native capture token");
      const { id } = await invoke({
        op: "meeting.create",
        title: "Synthetic",
        projectId: null,
      });
      await invoke({
        op: "record.start",
        id,
        inputToken: token,
        sampleRate: 48000,
      });
      return id;
    });
    expect((await summary()).audioClipCount).toBe(1);
    await page.waitForTimeout(550);
    await page.evaluate(async (id) => {
      await window.meeting.invoke({ op: "record.stop", id });
      await window.meeting.invoke({ op: "ambient.meeting", active: false });
    }, id);
    const wav = readFileSync(join(root, "library", "audio", `${id}.wav`));
    expect(wav.readUInt32LE(40)).toBeGreaterThan(0);
    expect(wav.readInt16LE(44)).toBe(1000);
    // A pipe-encoded clip must also work in the existing time-range importer.
    const promoted = await page.evaluate(async () => {
      const invoke = window.meeting.invoke;
      const { blocks } = await invoke({
        op: "ambient.timeline.get",
        date: new Date().toLocaleDateString("sv-SE"),
      });
      const clip = blocks.find((b: { audio?: unknown }) => b.audio).audio;
      const range = { start: clip.startedAt, end: clip.endedAt };
      const { revision } = await invoke({
        op: "ambient.range.preview",
        ...range,
      });
      const saved = await invoke({
        op: "ambient.range.create",
        ...range,
        revision,
        title: "Synthetic range",
        projectId: null,
        includeFrames: false,
      });
      return saved.audio;
    });
    expect(
      readFileSync(join(root, "library", "audio", promoted)).length,
    ).toBeGreaterThan(44);
    await expect
      .poll(async () => (await read()).ambient.status)
      .toBe("recording");
    await instance.evaluate(({ BrowserWindow, dialog }) => {
      dialog.showMessageBox = async () => {
        await new Promise((resolve) => setTimeout(resolve, 1600));
        return { response: 0, checkboxChecked: false };
      };
      BrowserWindow.getAllWindows()[0].close();
    });
    await expect.poll(() => instance.windows().length).toBe(0);
    await instance.evaluate(({ powerMonitor }) =>
      powerMonitor.emit("lock-screen"),
    );
    await instance.evaluate(({ powerMonitor }) =>
      powerMonitor.emit("unlock-screen"),
    );
    await instance.evaluate(({ app }) => {
      app.emit("second-instance");
    });
    page = await instance.firstWindow();
    await page.waitForSelector(".page-scroll");
    await expect
      .poll(async () => (await read()).ambient.status)
      .toBe("recording");
    expect((await read()).ambient.sessionId).toBe(session);
    await page.waitForTimeout(500);
    const exited = new Promise((resolve) => child.once("exit", resolve));
    await instance.evaluate(({ app }) => {
      setImmediate(() => {
        app.quit();
        app.quit();
      });
    });
    expect(await exited).toBe(0);
    const store = new Store(join(root, "library", "library.sqlite"));
    try {
      expect(store.ambientSession(session).status).toBe("complete");
      const clips = store.ambientClips(session);
      expect(clips.length).toBe(2);
      for (const c of clips) {
        const webm = join(root, "library", "ambient", "audio", session, c.file);
        const decoded = execFileSync(
          join(process.cwd(), ".local/bundled/media/ffmpeg.exe"),
          ["-v", "error", "-i", webm, "-f", "s16le", "pipe:1"],
        );
        expect(decoded.length).toBeGreaterThan(0);
      }
    } finally {
      store.close();
    }
  } finally {
    if (child.exitCode === null) await instance.close();
    rmSync(root, { recursive: true, force: true });
  }
});

for (const action of [
  "recover",
  "paused-failure",
  "handoff-reload",
  "stop",
  "revoke",
  "lock",
  "meeting",
] as const) {
  test(`scheduled capture after losing the stream: ${action}`, async () => {
    test.skip(process.platform !== "win32");
    const root = mkdtempSync(join(tmpdir(), "native-retry-"));
    const late = new Date().getHours() === 23;
    writeFileSync(
      join(root, "settings.json"),
      JSON.stringify({
        uiLanguage: "zh-CN",
        ambient: {
          ...ambientDefaults,
          enabled: true,
          consent: true,
          workdays: [0, 1, 2, 3, 4, 5, 6],
          workStart: late ? "22:00" : "00:00",
          workEnd: late ? "06:00" : "23:59",
        },
      }),
    );
    const instance = await electron.launch({
      args: ["."],
      env: { ...process.env, MEETING_DATA_DIR: root, MEETING_NATIVE_TEST: "1" },
    });
    try {
      const page = await instance.firstWindow();
      await page.waitForSelector(".page-scroll");
      await instance.evaluate(({ powerMonitor }) => {
        powerMonitor.getSystemIdleTime = () => 0;
        powerMonitor.getSystemIdleState = () => "active";
      });
      const read = () =>
        page.evaluate(
          async () => (await window.meeting.invoke({ op: "state" })).ambient,
        );
      await page.evaluate(() => window.meeting.invoke({ op: "ambient.start" }));
      await expect.poll(async () => (await read()).status).toBe("recording");
      const first = (await read()).sessionId;
      await page.waitForTimeout(500);
      if (action === "paused-failure") {
        // Simulate an encoder failure exactly while flushing a manual pause.
        const previous = await instance.evaluate(() => {
          const tool = process.env.FFMPEG!;
          process.env.FFMPEG = `${tool}.missing`;
          return tool;
        });
        await page.evaluate(() =>
          window.meeting.invoke({ op: "ambient.pause" }),
        );
        await expect.poll(async () => (await read()).status).toBe("error");
        await instance.evaluate((_e, tool) => {
          process.env.FFMPEG = tool;
        }, previous);
        await page.waitForTimeout(15800);
        expect((await read()).sessionId).toBeNull();
        await page.evaluate(() =>
          window.meeting.invoke({ op: "ambient.start" }),
        );
        await expect.poll(async () => (await read()).status).toBe("recording");
        return;
      }
      if (action === "handoff-reload") {
        // The new page does not own the old page's pending handoff.
        await page.evaluate(() => {
          void window.meeting
            .invoke({ op: "ambient.meeting", active: true })
            .catch(() => {});
        });
        await page.reload();
        await page.waitForSelector(".page-scroll");
        await expect.poll(async () => (await read()).meetingActive).toBe(false);
        await expect.poll(async () => (await read()).status).toBe("recording");
        expect((await read()).sessionId).toBe(first);
        return;
      }
      expect(
        await instance.evaluate(() =>
          (process as any)
            ._getActiveHandles()
            .find(
              (h: any) =>
                h.spawnargs?.[1] === "--test-ambient" &&
                h.spawnfile?.endsWith("meeting-capture.exe"),
            )
            ?.kill(),
        ),
      ).toBe(true);
      if (action !== "recover") {
        await expect
          .poll(async () => (await read()).status, { intervals: [30] })
          .toBe("error");
        if (action === "lock") {
          await instance.evaluate(({ powerMonitor }) => {
            powerMonitor.getSystemIdleState = () => "locked";
            powerMonitor.emit("lock-screen");
          });
        } else if (action === "stop") {
          await page.evaluate(() =>
            window.meeting.invoke({ op: "ambient.stop" }),
          );
        } else if (action === "meeting") {
          await page.evaluate(() =>
            window.meeting.invoke({ op: "ambient.meeting", active: true }),
          );
        } else {
          await page.evaluate(async () => {
            const { settings } = await window.meeting.invoke({ op: "state" });
            await window.meeting.invoke({
              op: "settings.save",
              settings: {
                ...settings,
                ambient: { ...settings.ambient, consent: false },
              },
            });
          });
        }
        await page.waitForTimeout(1600);
        expect((await read()).sessionId).toBeNull();
        return;
      }
      await expect
        .poll(
          async () => {
            const state = await read();
            return state.status === "recording" && state.sessionId !== first;
          },
          { timeout: 4500 },
        )
        .toBe(true);
      await page.evaluate(() => window.meeting.invoke({ op: "ambient.stop" }));
      await expect.poll(async () => (await read()).status).toBe("off");
      await page.waitForTimeout(1300);
      expect((await read()).status).toBe("off");
    } finally {
      await instance.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test("native loss saves received audio; revoking consent discards the next tail", async () => {
  test.skip(process.platform !== "win32");
  const root = mkdtempSync(join(tmpdir(), "native-loss-"));
  writeFileSync(
    join(root, "settings.json"),
    JSON.stringify({
      uiLanguage: "zh-CN",
      ambient: {
        ...ambientDefaults,
        workdays: [],
        enabled: true,
        consent: true,
      },
    }),
  );
  const instance = await electron.launch({
    args: ["."],
    env: { ...process.env, MEETING_DATA_DIR: root, MEETING_NATIVE_TEST: "1" },
  });
  try {
    const page = await instance.firstWindow();
    await page.waitForSelector(".page-scroll");
    await instance.evaluate(({ powerMonitor }) => {
      powerMonitor.getSystemIdleTime = () => 0;
      powerMonitor.getSystemIdleState = () => "active";
    });
    const status = () =>
      page.evaluate(
        async () =>
          (await window.meeting.invoke({ op: "state" })).ambient.status,
      );
    const start = async () => {
      await page.evaluate(() => window.meeting.invoke({ op: "ambient.start" }));
      await expect.poll(status).toBe("recording");
      await page.waitForTimeout(700);
    };
    await start();
    const killed = await instance.evaluate(() => {
      // Limit fault injection strictly to this test's own synthetic child.
      const handles = (process as any)._getActiveHandles();
      const child = handles.find(
        (h: any) =>
          h.spawnargs?.[1] === "--test-ambient" &&
          h.spawnfile?.endsWith("meeting-capture.exe"),
      );
      return child?.kill();
    });
    expect(killed).toBe(true);
    await expect.poll(status).toBe("error");
    expect(
      (
        await page.evaluate(() =>
          window.meeting.invoke({ op: "ambient.summary" }),
        )
      ).audioClipCount,
    ).toBe(1);
    await start();
    await page.evaluate(async () => {
      const { settings } = await window.meeting.invoke({ op: "state" });
      await window.meeting.invoke({
        op: "settings.save",
        settings: {
          ...settings,
          ambient: { ...settings.ambient, consent: false },
        },
      });
    });
    await expect.poll(status).toBe("off");
    expect(
      (
        await page.evaluate(() =>
          window.meeting.invoke({ op: "ambient.summary" }),
        )
      ).audioClipCount,
    ).toBe(0);
  } finally {
    await instance.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("rejected database write rolls back WAV initialization and releases the preview", async () => {
  test.skip(process.platform !== "win32");
  const root = mkdtempSync(join(tmpdir(), "native-reject-"));
  const file = join(root, "library", "library.sqlite");
  const db = new Store(file);
  const meeting = db.createMeeting("Synthetic", null);
  db.db.exec(
    `CREATE TRIGGER deny_record BEFORE INSERT ON meetings WHEN json_extract(NEW.data,'$.status')='recording' BEGIN SELECT RAISE(ABORT,'synthetic refusal'); END`,
  );
  const instance = await electron.launch({
    args: ["."],
    env: { ...process.env, MEETING_DATA_DIR: root, MEETING_NATIVE_TEST: "1" },
  });
  try {
    const page = await instance.firstWindow();
    await page.waitForSelector(".page-scroll");
    const begin = () =>
      page.evaluate(async (id) => {
        const invoke = window.meeting.invoke;
        await invoke({ op: "ambient.meeting", active: true });
        const inputToken = await invoke({
          op: "record.input.prepare",
          microphone: true,
          system: true,
          screen: false,
          deviceId: "",
        });
        await invoke({ op: "record.start", id, sampleRate: 48000, inputToken });
      }, meeting.id);
    await expect(begin()).rejects.toThrow(/synthetic refusal/);
    expect(readdirSync(join(root, "library", "audio"))).toHaveLength(0);
    expect(db.get<typeof meeting>("meetings", meeting.id).audio).toBeNull();
    await expect
      .poll(() =>
        instance.evaluate(() =>
          (process as any)
            ._getActiveHandles()
            .some((h: any) => h.spawnargs?.[1] === "--test-meeting"),
        ),
      )
      .toBe(false);
    await page.evaluate(() =>
      window.meeting.invoke({ op: "ambient.meeting", active: false }),
    );
    db.db.exec("DROP TRIGGER deny_record");
    await begin();
    await page.evaluate(
      (id) => window.meeting.invoke({ op: "record.stop", id }),
      meeting.id,
    );
    expect(db.get<typeof meeting>("meetings", meeting.id).status).toBe("ready");
  } finally {
    await instance.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
