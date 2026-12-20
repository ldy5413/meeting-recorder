import { test, expect, _electron as electron } from "@playwright/test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Store } from "../../electron/store";
import type { Analysis, Job } from "../../shared/types";

test("state reloads only after a change; audit payloads load on request", async () => {
  const data = mkdtempSync(join(tmpdir(), "meeting-state-e2e-"));
  const store = new Store(join(data, "library", "library.sqlite"));
  const created = store.createMeeting("按需刷新验收", null);
  const meeting = store.saveTranscript(
    created.id,
    0,
    [
      {
        id: randomUUID(),
        start: 0,
        end: 2,
        speaker: "speaker-1",
        text: "会议决定采用按需刷新。",
      },
    ],
    {},
  );
  const raw = '{"claims":[{"kind":"decision"}]}';
  const analysis: Analysis = {
    id: randomUUID(),
    created: new Date().toISOString(),
    version: 1,
    raw,
    editedNotes: null,
    claims: [
      {
        kind: "decision",
        text: "采用按需刷新",
        owner: null,
        due: null,
        change: "new",
        targetId: null,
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
  const job: Job = {
    id: randomUUID(),
    meetingId: meeting.id,
    kind: "analyze",
    status: "complete",
    step: "完成",
    error: null,
    remoteId: null,
    version: 1,
    created: new Date().toISOString(),
    checkpoint: ['{"claims":[]}'],
  };
  store.put("jobs", job);
  store.close();
  const app = await electron.launch({
    args: [".", "--lang=zh-CN"],
    env: { ...process.env, MEETING_DATA_DIR: data },
  });
  try {
    const page = await app.firstWindow();
    const invoke = (request: unknown) =>
      page.evaluate((r) => (window as any).meeting.invoke(r), request);
    const state = await invoke({ op: "state" });
    expect(state.meetings[0].analyses[0].raw).toBeUndefined();
    expect(state.jobs[0].checkpoint).toBeUndefined();
    const changed = (revision: string) =>
      invoke({ op: "state.changed", revision });
    // An idle app has nothing to reload.
    await page.waitForTimeout(6000);
    expect(await changed(state.revision)).toBe(false);
    await invoke({ op: "project.create", name: "变化检测" });
    expect(await changed(state.revision)).toBe(true);
    const current = await invoke({ op: "state" });
    expect(await changed(current.revision)).toBe(false);
    // Settings are a file: a new value is a change the database cannot show,
    // while saving the same settings again leaves nothing to reload.
    await invoke({
      op: "settings.save",
      settings: { ...state.settings, model: "changed" },
    });
    expect(await changed(current.revision)).toBe(true);
    const saved = await invoke({ op: "state" });
    expect(saved.settings.model).toBe("changed");
    expect(await changed(saved.revision)).toBe(false);
    await invoke({ op: "settings.save", settings: saved.settings });
    expect(await changed(saved.revision)).toBe(false);
    // Another reader fetching state must not consume the window's change.
    await invoke({
      op: "meeting.create",
      title: "后台新增的会议",
      projectId: null,
    });
    for (let i = 0; i < 3; i++) await invoke({ op: "state" });
    await expect(page.locator(".meeting-row")).toHaveCount(2);
    // The omitted payloads remain available to whoever asks.
    expect(
      await invoke({
        op: "analysis.raw",
        id: meeting.id,
        analysisId: analysis.id,
      }),
    ).toBe(raw);
    expect(await invoke({ op: "job.get", id: job.id })).toEqual(job);

    await page
      .locator(".meeting-row")
      .filter({ hasText: meeting.title })
      .click();
    await page.getByRole("button", { name: "详细分析", exact: true }).click();
    const summary = page.getByText("原始模型输出", { exact: true });
    const panel = page.locator("details").filter({ has: summary });
    const output = panel.locator("pre");
    await expect(output).toHaveText("");
    // A failed lookup must not be cached as model output.
    const writer = new Store(join(data, "library", "library.sqlite"));
    try {
      const missing = {
        ...meeting,
        analyses: [{ ...analysis, raw: undefined }],
      };
      writer.put("meetings", missing);
      await summary.click();
      await expect(panel.getByRole("alert")).toHaveText("分析不存在");
      await expect(output).toHaveText("");
      await summary.click();
      writer.put("meetings", meeting);
    } finally {
      writer.close();
    }
    await summary.click();
    await expect(output).toHaveText(raw);
    await expect(panel.getByRole("alert")).toHaveCount(0);
  } finally {
    await app.close();
  }
});
