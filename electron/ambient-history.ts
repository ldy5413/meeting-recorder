import { nativeImage } from "electron";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { screenChanged } from "../shared/ambient-calendar";
import type { AmbientTimelineBlock } from "../shared/ambient";
import type { Store } from "./store";

// Only the change flags survive a request, never the decoded screenshots.
const cache = new Map<string, boolean>();
export async function describeLegacyFrames(
  store: Store,
  library: string,
  blocks: AmbientTimelineBlock[],
) {
  const legacy = new Set(
    blocks.flatMap((b) =>
      b.audio && !b.audio.activity ? [b.audio.sessionId] : [],
    ),
  );
  const roots = new Map(
    [...legacy].map((id) => [
      id,
      store.ambientSession(id).settings.storageDirectory.trim() ||
        join(library, "ambient"),
    ]),
  );
  const last = new Map<
    string,
    { id: string; path: string; pixels?: Uint8Array }
  >();
  const thumbnail = async (file: string) => {
    const buffer = await readFile(file);
    const image = nativeImage.createFromBuffer(buffer);
    if (!image.isEmpty())
      return image
        .resize({ width: 96, height: 54, quality: "good" })
        .toBitmap();
  };
  for (const { frame } of blocks) {
    if (!frame || frame.excluded || !legacy.has(frame.sessionId)) continue;
    if (
      !/^[a-f0-9-]{36}$/i.test(frame.sessionId) ||
      !/^[a-f0-9-]+\.jpg$/i.test(frame.file)
    )
      continue;
    const key = `${frame.sessionId}/${frame.displayId}`;
    const path = join(
      roots.get(frame.sessionId)!,
      "frames",
      frame.sessionId,
      frame.file,
    );
    const previous = last.get(key);
    last.set(key, { path, id: frame.id });
    if (!previous) continue;
    const pair = `${previous.id}/${frame.id}`;
    if (cache.has(pair)) {
      frame.changed = cache.get(pair);
      continue;
    }
    try {
      const before = previous.pixels ?? (await thumbnail(previous.path));
      const after = await thumbnail(path);
      last.set(key, { path, id: frame.id, pixels: after });
      if (!before || !after) continue;
      frame.changed = screenChanged(before, after);
      if (frame.changed !== undefined) cache.set(pair, frame.changed);
      if (cache.size > 20000) cache.clear();
    } catch {
      /* Missing or expired images provide no evidence. */
    }
  }
}
