import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { tmpdir } from "node:os";
import * as tar from "tar";
import { Store } from "../electron/store";
import { backup, stageRestore } from "../electron/backup";
import { ambientDefaults } from "../shared/ambient";

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(join(tmpdir(), "backup-"));
  const library = join(root, "library");
  fs.mkdirSync(join(library, "audio"), { recursive: true });
  const store = new Store(join(library, "library.sqlite"));
  t.after(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { library, store, archive: join(root, "backup.tar.gz"), root };
}

function addMedia(store: Store, library: string, storageDirectory = "") {
  const { id } = store.createAmbientSession({
    ...ambientDefaults,
    storageDirectory,
  });
  const root = storageDirectory || join(library, "ambient");
  const audio = join(root, "audio", id);
  const frames = join(root, "frames", id);
  fs.mkdirSync(audio, { recursive: true });
  fs.mkdirSync(frames, { recursive: true });
  const now = new Date().toISOString();
  const old = new Date(Date.now() - 3 * 86400000).toISOString();
  const clips = [now, old, old].map((date, sequence) => {
    const file = `${id}-${sequence}.webm`;
    store.putAmbientClip({
      id: randomUUID(),
      sessionId: id,
      file,
      startedAt: date,
      endedAt: date,
      sequence,
      bytes: 5,
      vad: "speech",
      retained: sequence === 2,
    });
    fs.writeFileSync(join(audio, file), "audio");
    return file;
  });
  const frame = `${id}-${randomUUID()}.jpg`;
  store.putAmbientFrame({
    id: randomUUID(),
    sessionId: id,
    file: frame,
    capturedAt: now,
    displayId: "1",
    displayName: "screen",
    width: 10,
    height: 10,
    excluded: false,
  });
  fs.writeFileSync(join(frames, frame), "image");
  fs.writeFileSync(join(frames, `${id}-${randomUUID()}.jpg`), "unreferenced");
  store.finishAmbientSession(id);
  return { id, clips, frame };
}

test("backup restores current and retained ambient media under the new library, including custom roots", async (t) => {
  const { library, store, root, archive } = fixture(t);
  const custom = join(root, "external");
  const sessions = [addMedia(store, library), addMedia(store, library, custom)];
  await backup(store, library, archive, 2);
  assert.equal(
    store.ambientSession(sessions[1].id).settings.storageDirectory,
    custom,
  );
  const staging = await stageRestore(archive, library);
  const restored = new Store(join(staging, "library.sqlite"));
  try {
    for (const { id, clips, frame } of sessions) {
      assert.equal(restored.ambientSession(id).settings.storageDirectory, "");
      const audio = join(staging, "ambient", "audio", id);
      const frames = join(staging, "ambient", "frames", id);
      assert.deepEqual(fs.readdirSync(audio).sort(), [clips[0], clips[2]]);
      assert.deepEqual(fs.readdirSync(frames), [frame]);
      assert.equal(fs.readFileSync(join(audio, clips[0]), "utf8"), "audio");
      assert.equal(fs.readFileSync(join(frames, frame), "utf8"), "image");
    }
  } finally {
    restored.close();
  }
  const { id, frame } = sessions[0];
  fs.unlinkSync(join(staging, "ambient", "frames", id, frame));
  await tar.c({ file: archive, cwd: staging }, [
    "manifest.json",
    "library.sqlite",
    "audio",
    "frames",
    "ambient",
  ]);
  await assert.rejects(stageRestore(archive, library), /全天/);
});

test("legacy backups without ambient files restore without following custom storage paths", async (t) => {
  const { library, store, root, archive } = fixture(t);
  const { id } = addMedia(store, library, join(root, "external"));
  store.db
    .exec(`UPDATE ambient_sessions SET data=replace(data,'"storageDirectory":','"storageDirectory":"","storageDirectory":');
    PRAGMA wal_checkpoint(TRUNCATE)`);
  fs.writeFileSync(
    join(library, "manifest.json"),
    JSON.stringify({ format: "meeting-recorder", version: 3 }),
  );
  await tar.c({ file: archive, cwd: library }, [
    "manifest.json",
    "library.sqlite",
    "audio",
  ]);
  const restored = new Store(
    join(await stageRestore(archive, library), "library.sqlite"),
  );
  try {
    assert.equal(restored.ambientSession(id).settings.storageDirectory, "");
  } finally {
    restored.close();
  }
  store.db.exec(
    `UPDATE ambient_clips SET data=json_set(data,'$.file','../unrelated.webm'); PRAGMA wal_checkpoint(TRUNCATE)`,
  );
  await tar.c({ file: archive, cwd: library }, [
    "manifest.json",
    "library.sqlite",
    "audio",
  ]);
  await assert.rejects(stageRestore(archive, library), /全天/);
});

test("backup reports missing in-retention files without counting expired media", async (t) => {
  const { library, store, archive } = fixture(t);
  const { id, clips } = addMedia(store, library);
  fs.unlinkSync(join(library, "ambient", "audio", id, clips[0]));
  assert.deepEqual(await backup(store, library, archive, 2), {
    missingAmbient: 1,
  });
  await stageRestore(archive, library);
});

test("backup fails if an active custom storage root is offline", async (t) => {
  const { library, store, root, archive } = fixture(t);
  const custom = join(root, "external");
  addMedia(store, library, custom);
  fs.renameSync(custom, join(root, "offline"));
  await assert.rejects(backup(store, library, archive), /全天/);
  assert.equal(fs.existsSync(archive), false);
});

test("restore accepts archives created before ambient storage existed", async (t) => {
  const { library, store, archive } = fixture(t);
  store.db.exec(`DROP TABLE ambient_sessions; DROP TABLE ambient_clips;
    DROP TABLE ambient_frames; PRAGMA wal_checkpoint(TRUNCATE)`);
  fs.writeFileSync(
    join(library, "manifest.json"),
    JSON.stringify({ format: "meeting-recorder", version: 2 }),
  );
  await tar.c({ file: archive, cwd: library }, [
    "manifest.json",
    "library.sqlite",
    "audio",
  ]);
  await stageRestore(archive, library);
});

test("backup rejects aggregate sizes above the restore limit before creating the archive", async (t) => {
  const { library, store, archive } = fixture(t);
  for (let i = 0; i < 2; i++)
    fs.writeFileSync(join(library, "audio", `${randomUUID()}.mp4`), "small");
  const original = fs.lstatSync;
  t.mock.method(fs, "lstatSync", (path: string) => {
    const stats = original(path);
    if (String(path).endsWith(".mp4")) stats.size = 16 * 1024 ** 3;
    return stats;
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(backup(store, library, archive), /30 GB/);
    assert.equal(fs.existsSync(archive), false);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});
