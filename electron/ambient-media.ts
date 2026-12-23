import { join } from "node:path";
import type { AmbientClip, AmbientFrame } from "../shared/ambient";

export function ambientMediaPath(
  host: string,
  name: string,
  clips: AmbientClip[],
  frames: AmbientFrame[],
  storageDirectory: (sessionId: string) => string,
) {
  const match = /^(audio|frames)\/([a-f0-9-]{36})\/([^/\\]+)$/i.exec(
    `${host === "ambient-audio" ? "audio" : host === "ambient-frames" ? "frames" : host}/${name}`,
  );
  if (!match) return undefined;
  const [, kind, sessionId, file] = match;
  const valid =
    kind === "audio"
      ? clips.some((clip) => clip.sessionId === sessionId && clip.file === file)
      : frames.some(
          (frame) => frame.sessionId === sessionId && frame.file === file,
        );
  if (!valid) return undefined;
  return join(storageDirectory(sessionId), kind, sessionId, file);
}
