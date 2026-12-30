import { test, expect, _electron as electron } from "@playwright/test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../../electron/store";
import type { Meeting } from "../../shared/types";

for (const via of ["window", "quit", "timeout"]) {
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
        dialog.showMessageBoxSync = () => 1;
        const win = BrowserWindow.getAllWindows()[0];
        setImmediate(() => {
          if (via === "window") win.close();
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
