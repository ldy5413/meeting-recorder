import { applyStoredTheme } from "../shared/appearance";
import { ipcRenderer } from "electron";
import { translate, type MessageKey } from "../shared/messages";
import type { OverlayAction, OverlayState } from "../shared/recording-guard";

function clock(seconds: number) {
  return [
    Math.floor(seconds / 3600),
    Math.floor((seconds / 60) % 60),
    Math.floor(seconds % 60),
  ]
    .map((value) => String(value).padStart(2, "0"))
    .join(":");
}

// No application bridge or page scripts. Only these controls can send actions.
window.addEventListener("DOMContentLoaded", () => {
  applyStoredTheme();
  window.addEventListener("storage", applyStoredTheme);
  const byId = (id: string) => document.getElementById(id)!;
  const setLabel = (button: HTMLElement, label: string) => {
    button.ariaLabel = button.title = label;
  };
  const toggle = byId("toggle");
  const stop = byId("stop");
  const dismiss = byId("dismiss");
  let revision = 0;
  const send = (action: OverlayAction) =>
    ipcRenderer.send("overlay:event", revision, action);
  toggle.onclick = () =>
    send(toggle.dataset.action === "pause" ? "pause" : "resume");
  stop.onclick = () => send("stop");
  byId("continue").onclick = dismiss.onclick = () => send("continue");
  window.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && document.body.dataset.reminder)
      send("continue");
  });

  ipcRenderer.on(
    "overlay:state",
    (_, state: OverlayState, nextRevision: number) => {
      const { locale, elapsed, paused, reminder, remaining } = state;
      const t = (key: MessageKey) => translate(locale, key);
      byId("elapsed").textContent = clock(elapsed);
      if (reminder) {
        byId("remaining").textContent =
          remaining === undefined
            ? t("是否继续录制？")
            : translate(locale, "将在 {p0} 秒后自动结束并保存。", {
                p0: remaining,
              });
      }
      // Leave the alert and active control alone between clock ticks.
      if (
        revision === nextRevision &&
        document.documentElement.lang === locale &&
        document.body.classList.contains("paused") === paused
      )
        return;
      document.documentElement.lang = locale;
      document.title =
        t("会议手记") + " · " + t(paused ? "录制已暂停" : "录制中");
      document.body.dataset.reminder = reminder ?? "";
      document.body.classList.toggle("paused", paused);
      byId("status").textContent = t(paused ? "录制已暂停" : "录制中");
      toggle.dataset.action = paused ? "resume" : "pause";
      setLabel(toggle, t(paused ? "继续" : "暂停"));
      setLabel(stop, t("结束并保存"));
      byId("stop-text").textContent = stop.title;
      if (reminder) {
        setLabel(dismiss, t("关闭提醒并继续录制"));
        byId("continue").textContent = t("继续录制");
        byId("reason").textContent = t(
          reminder === "silence"
            ? "长时间未检测到人声"
            : reminder === "call"
              ? "会议通话可能已结束"
              : "录制时间较长",
        );
      }
      if (revision === nextRevision) return;
      revision = nextRevision;
      // Acknowledge only after a frame with this prompt has been painted.
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          if (revision === nextRevision)
            ipcRenderer.send("overlay:event", nextRevision, "painted");
        }),
      );
    },
  );
});
