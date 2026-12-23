import { useEffect } from "react";
import type { Bridge } from "../shared/types";
import { AmbientRecorder } from "./ambient-recorder";

export function useAmbientRecording(
  api: Bridge,
  setError: (message: string) => void,
) {
  useEffect(() => {
    let recorder: AmbientRecorder | undefined;
    // The last chunk and device release must finish before trying to resume.
    let pending = Promise.resolve();
    const unsubscribe = api.onAmbientCommand?.((command) => {
      pending = pending
        .then(async () => {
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
        })
        .catch((error) => setError(error.message));
    });
    return () => {
      unsubscribe?.();
      void pending.then(() => recorder?.stop()).catch(() => {});
    };
  }, [api, setError]);
}
