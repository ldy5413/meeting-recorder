import { useEffect, useRef } from "react";
import type { Bridge } from "../shared/types";
import { AmbientRecorder } from "./ambient-recorder";

export function useAmbientRecording(
  api: Bridge,
  setError: (message: string) => void,
) {
  const pending = useRef(Promise.resolve());
  const pause = useRef(Promise.resolve());
  useEffect(() => {
    let recorder: AmbientRecorder | undefined;
    // The last chunk and device release must finish before trying to resume.
    const unsubscribe = api.onAmbientCommand?.((command) => {
      const task = pending.current.then(async () => {
        if (command.action === "start") {
          recorder = new AmbientRecorder(api);
          try {
            await recorder.start(command.sessionId);
          } catch (error) {
            recorder = undefined;
            await api.invoke({
              op: "ambient.audio.error",
              sessionId: command.sessionId,
              message: (error as Error).message,
            });
            throw error;
          }
        } else if (command.action === "pause") await recorder?.pause();
        else if (command.action === "resume") await recorder?.resume();
        else {
          await recorder?.stop();
          recorder = undefined;
        }
      });
      pause.current = command.action === "pause" ? task : Promise.resolve();
      pending.current = task.catch((error) => setError(error.message));
    });
    return () => {
      unsubscribe?.();
      void pending.current.then(() => recorder?.stop()).catch(() => {});
    };
  }, [api, setError]);

  return async (active: boolean) => {
    // The main process queues pause before replying. Wait for the actual device release.
    await api.invoke({ op: "ambient.meeting", active });
    if (active) await Promise.all([pending.current, pause.current]);
  };
}
