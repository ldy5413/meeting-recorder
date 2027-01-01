import assert from "node:assert/strict";
import test from "node:test";
import { mapDisplays } from "../electron/native-worker";

const physical = [
  { x: -3840, y: 0, width: 3840, height: 2400 },
  { x: 3840, y: 0, width: 3840, height: 2160 },
  { x: 0, y: 0, width: 3840, height: 2160 },
];
const connected = [
  { id: 1, bounds: { x: -2195, y: 0, width: 2195, height: 1372 } },
  { id: 2, bounds: { x: 2560, y: 0, width: 2560, height: 1440 } },
  { id: 3, bounds: { x: 0, y: 0, width: 2560, height: 1440 } },
];
const sources = [3, 1, 2].map((n) => ({
  id: `screen:${n}:0`,
  name: `Screen ${n}`,
  display_id: String(n),
}));
const toDip = (rect: Electron.Rectangle) =>
  connected[physical.indexOf(rect)].bounds;

test("175% and 150% displays use exact physical bounds in source order", () => {
  const displays = mapDisplays(sources, connected, physical, toDip);
  assert.deepEqual(
    displays.map(({ id, name, ...bounds }) => bounds),
    [physical[2], physical[0], physical[1]],
  );
  assert.deepEqual(
    displays.map((d) => d.id),
    sources.map((s) => s.id),
  );
});

test("screen mapping rejects missing, stale, ambiguous or reused monitors", () => {
  assert.throws(() =>
    mapDisplays(sources, connected, physical.slice(1), toDip),
  );
  assert.throws(() =>
    mapDisplays(sources, connected, physical, (r) => ({ ...toDip(r), y: 1 })),
  );
  assert.throws(() =>
    mapDisplays(sources, connected, physical, () => connected[2].bounds),
  );
  assert.throws(() =>
    mapDisplays(
      [sources[0], sources[0], sources[1]],
      connected,
      physical,
      toDip,
    ),
  );
});
