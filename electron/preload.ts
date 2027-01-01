import { contextBridge, ipcRenderer } from "electron";
import type { AskProgress, Bridge, Request } from "../shared/types";
ipcRenderer.on("meeting:capture-stop", () =>
  window.dispatchEvent(new Event("meeting-stop-request")),
);
contextBridge.exposeInMainWorld("meeting", {
  supportsMeetingInput: process.platform === "win32",
  onGuardControl: (listener) => {
    const handle = (
      _event: Electron.IpcRendererEvent,
      ...args: Parameters<typeof listener>
    ) => listener(...args);
    ipcRenderer.on("meeting:guard", handle);
    return () => {
      ipcRenderer.removeListener("meeting:guard", handle);
    };
  },
  onAmbientCommand: (listener) => {
    const handle = (
      _event: Electron.IpcRendererEvent,
      command: Parameters<typeof listener>[0],
    ) => listener(command);
    ipcRenderer.on("ambient:command", handle);
    return () => ipcRenderer.removeListener("ambient:command", handle);
  },
  invoke: async (request: Request, onAskProgress) => {
    const id =
      request.op === "ask" && onAskProgress ? crypto.randomUUID() : undefined;
    const progress = (
      _event: Electron.IpcRendererEvent,
      requestId: string,
      value: AskProgress,
    ) => {
      if (requestId === id) onAskProgress?.(value);
    };
    if (id) ipcRenderer.on("meeting:ask-progress", progress);
    try {
      const result = await ipcRenderer.invoke("meeting:request", request, id);
      if (!result.ok)
        throw Object.assign(new Error(result.error), {
          messageDescriptor: result.errorMessage,
        });
      return result.value;
    } finally {
      if (id) ipcRenderer.removeListener("meeting:ask-progress", progress);
    }
  },
} satisfies Bridge);
