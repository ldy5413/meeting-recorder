import { test, expect, _electron as electron } from "@playwright/test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../../electron/store";
import type { Meeting } from "../../shared/types";

test("save and quit asks again if a different recording has started", async () => {
  const root = mkdtempSync(join(tmpdir(), "recording-replaced-"));
  const app = await electron.launch({
    args: ["."],
    env: { ...process.env, MEETING_DATA_DIR: root },
  });
  const child = app.process();
  try {
    const page = await app.firstWindow();
    await page.waitForSelector(".page-scroll");
    const start = () =>
      page.evaluate(async () => {
        const invoke = window.meeting.invoke;
        const { id } = await invoke({
          op: "meeting.create",
          title: "Synthetic",
          projectId: null,
        });
        await invoke({ op: "record.start", id, sampleRate: 48000 });
        return id;
      });
    const first = await start();
    await app.evaluate(({ BrowserWindow, dialog }) => {
      let answer!: () => void;
      const pending = new Promise<void>((resolve) => (answer = resolve));
      Object.assign(globalThis, { answer, confirmations: 0 });
      dialog.showMessageBox = async () => {
        const count = ++(globalThis as any).confirmations;
        if (count === 1) await pending;
        return { response: count === 1 ? 1 : 0, checkboxChecked: false };
      };
      BrowserWindow.getAllWindows()[0].close();
    });
    const count = () => app.evaluate(() => (globalThis as any).confirmations);
    await expect.poll(count).toBe(1);
    await page.evaluate(
      (id) => window.meeting.invoke({ op: "record.stop", id }),
      first,
    );
    const second = await start();
    await app.evaluate(() => (globalThis as any).answer());
    await expect.poll(count).toBe(2);
    await page.evaluate(async (id) => {
      await window.meeting.invoke({
        op: "record.chunk",
        id,
        seq: 0,
        mic: new Uint8Array([42, 0]),
        system: new Uint8Array(2),
      });
      await window.meeting.invoke({ op: "record.stop", id });
    }, second);
  } finally {
    if (child.exitCode === null) await app.close();
    rmSync(root, { recursive: true, force: true });
  }
});

for (const via of ["window", "quit", "timeout", "already-stopped"]) {
  test(`recording exit: ${via} waits for the last chunk or marks interruption`, async () => {
    const root = mkdtempSync(join(tmpdir(), "recording-exit-"));
    const app = await electron.launch({
      args: ["."],
      env: { ...process.env, MEETING_DATA_DIR: root },
    });
    const child = app.process();
    try {
      const page = await app.firstWindow();
      await page.waitForSelector(".page-scroll");
      const id = await page.evaluate(async (via) => {
        const invoke = window.meeting.invoke;
        const { id } = await invoke({
          op: "meeting.create",
          title: "Synthetic",
          projectId: null,
        });
        await invoke({ op: "record.start", id, sampleRate: 48000 });
        if (via !== "timeout") {
          window.addEventListener("meeting-stop-request", async () => {
            await new Promise((resolve) => setTimeout(resolve, 100));
            await invoke({
              op: "record.chunk",
              id,
              seq: 0,
              mic: new Uint8Array([42, 0]),
              system: new Uint8Array(2),
            });
            await invoke({ op: "record.stop", id });
          });
        }
        return id;
      }, via);
      const closed = new Promise<void>((resolve) =>
        child.once("exit", () => resolve()),
      );
      await app.evaluate(({ app, BrowserWindow, dialog }, via) => {
        const win = BrowserWindow.getAllWindows()[0];
        dialog.showMessageBox = async () => {
          if (via === "already-stopped") {
            await win.webContents.executeJavaScript(`(async () => {
              const invoke = window.meeting.invoke;
              const id = (await invoke({op:'state'})).meetings[0].id;
              await invoke({op:'record.chunk',id,seq:0,mic:new Uint8Array([42,0]),system:new Uint8Array(2)});
              await invoke({op:'record.stop',id});
            })()`);
          }
          return { response: 1, checkboxChecked: false };
        };
        setImmediate(() => {
          if (via === "window" || via === "already-stopped") win.close();
          else app.quit();
          if (via === "quit" && !win.isDestroyed()) app.quit();
        });
      }, via);
      await closed;
      const store = new Store(join(root, "library", "library.sqlite"));
      try {
        const m = store.get<Meeting>("meetings", id);
        expect(m.status).toBe(via === "timeout" ? "interrupted" : "ready");
        if (via !== "timeout") {
          const wav = readFileSync(join(root, "library", "audio", m.audio!));
          expect(wav.readUInt32LE(40)).toBe(2);
          expect(wav.readInt16LE(44)).toBe(42);
        }
      } finally {
        store.close();
      }
    } finally {
      if (child.exitCode === null) await app.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
}
