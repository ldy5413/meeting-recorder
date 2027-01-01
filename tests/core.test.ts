import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  appendFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import * as tar from "tar";
import { Store, checkEvidence, validateClaims } from "../electron/store";
import { Recording, repairWav, recoverRecording } from "../electron/audio";
import { backup, stageRestore } from "../electron/backup";
import { subtitle } from "../electron/export";
import { batches, endpoint, Services } from "../electron/services";
import type { Meeting, Claim, RecordItem, Job } from "../shared/types";
import { contextOf } from "../shared/analysis";
import { ambientDefaults } from "../shared/ambient";
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "meeting-test-"));
  const library = join(root, "library");
  mkdirSync(join(library, "audio"), { recursive: true });
  const store = new Store(join(library, "library.sqlite"));
  const project = store.createProject("项目甲");
  const meeting = store.createMeeting("设计讨论", project.id);
  return { root, library, store, project, meeting };
}
test("project defaults, isolated meeting settings, template snapshots and backup roundtrip", async () => {
  const { store, library, root, project, meeting } = fixture();
  try {
    const template = store.saveTemplate("周报", "按人整理，不推断身份");
    const context = {
      ...contextOf(),
      background: "待讨论项目，不代表已决定",
      keywords: ["XRD"],
      templateId: template.id,
    };
    store.configure("projects", project.id, context);
    assert.equal(
      store.get<Meeting>("meetings", meeting.id).context!.background,
      "",
    );
    const copied = store.createMeeting("新周会", project.id);
    assert.deepEqual(copied.context, context);
    store.configure("meetings", copied.id, {
      ...context,
      background: "单场背景",
    });
    assert.deepEqual(store.get<any>("projects", project.id).context, context);
    const snapshot = store.snapshot(store.get<Meeting>("meetings", copied.id));
    store.saveTemplate("改名", "改要求", template.id);
    store.deleteTemplate(template.id);
    assert.equal(snapshot.template.requirements, "按人整理，不推断身份");
    assert.throws(() => store.snapshot(copied), /模板已删除/);
    store.configure("projects", project.id, {
      ...context,
      templateId: "weekly",
    });
    store.reloadDefaults(copied.id);
    assert.equal(
      store.get<Meeting>("meetings", copied.id).context!.templateId,
      "weekly",
    );
    const custom = store.saveTemplate("恢复模板", "按主题整理");
    const archive = join(root, "context-backup.tar.gz");
    await backup(store, library, archive);
    const staging = await stageRestore(archive, library);
    const restored = new Store(join(staging, "library.sqlite"));
    assert.deepEqual(restored.templates(), store.templates());
    assert.ok(restored.templates().some((t) => t.id === custom.id));
    assert.deepEqual(
      restored.get("meetings", copied.id),
      store.get("meetings", copied.id),
    );
    restored.close();
    const legacy = { ...meeting };
    delete legacy.context;
    assert.equal(store.snapshot(legacy).template.id, "project-progress");
  } finally {
    store.close();
  }
});
test("historical meeting date drives retrieval instead of import date", () => {
  const { store, project } = fixture();
  try {
    const m = store.createMeeting(
      "历史会议",
      project.id,
      "2026-07-10T10:00:00-07:00",
    );
    store.saveTranscript(
      m.id,
      0,
      [
        {
          id: randomUUID(),
          start: 0,
          end: 1,
          speaker: "s1",
          text: "历史设计决定采用 SQLite",
        },
      ],
      {},
    );
    assert.equal(
      store.search("SQLite", project.id, null, "2026-07-01", "2026-07-31")
        .length,
      1,
    );
    assert.equal(
      store.search("SQLite", project.id, null, "2026-08-01", "2026-08-31")
        .length,
      0,
    );
    assert.notEqual(m.created, m.occurredAt);
  } finally {
    store.close();
  }
});
test("transcript versions, evidence guards, stale proposals, search and SRT", () => {
  const { store, meeting, project } = fixture();
  try {
    const segment = {
      id: randomUUID(),
      start: 1.125,
      end: 4.25,
      speaker: "s1",
      text: "张三负责 API 迁移，下周五完成。",
    };
    const m = store.saveTranscript(meeting.id, 0, [segment], {}, "raw output");
    const claim: Claim = {
      kind: "todo",
      text: "API 迁移",
      owner: "张三",
      due: "下周五",
      evidence: [{ segmentId: segment.id, quote: segment.text }],
      targetId: null,
      change: "new",
    };
    validateClaims([claim], m.segments, []);
    assert.throws(() =>
      checkEvidence([{ segmentId: segment.id, quote: "不存在" }], m.segments),
    );
    assert.throws(() =>
      validateClaims([{ ...claim, owner: "李四" }], m.segments, []),
    );
    const a = {
      id: randomUUID(),
      created: new Date().toISOString(),
      version: 1,
      claims: [claim],
      raw: "raw",
      editedNotes: null,
    };
    m.analyses.push(a);
    store.put("meetings", m);
    const r = store.accept(m.id, a.id, 0);
    assert.equal(r.owner, "张三");
    assert.throws(() => store.accept(m.id, a.id, 0));
    assert.equal(store.search("迁移", project.id, null, "", "").length, 1);
    assert.equal(store.search("API", null, m.id, "2099-01-01", "").length, 0);
    const edited = store.saveTranscript(
      m.id,
      1,
      [{ ...segment, text: "修改后的原文" }],
      {},
    );
    assert.equal(edited.analyses[0].raw, "raw");
    assert.equal(store.resolveEvidence(claim.evidence[0]).version, 1);
    assert.throws(() => store.accept(m.id, a.id, 0), /过期/);
    assert.throws(() => store.saveTranscript(m.id, 1, [segment], {}), /已更新/);
    assert.equal(
      store.db.prepare("SELECT COUNT(*) AS n FROM versions").get()?.n,
      2,
    );
    assert.match(subtitle(m), /00:00:01,125 --> 00:00:04,250/);
  } finally {
    store.close();
  }
});
test("historical segment IDs stay bound to their original meeting", () => {
  const { store, meeting } = fixture();
  try {
    const original = {
      id: randomUUID(),
      start: 0,
      end: 1,
      speaker: "s1",
      text: "原始证据",
    };
    store.saveTranscript(meeting.id, 0, [original], {});
    store.saveTranscript(
      meeting.id,
      1,
      [{ ...original, id: randomUUID() }],
      {},
    );
    const other = store.createMeeting("另一场会议", null);
    assert.throws(
      () => store.saveTranscript(other.id, 0, [original], {}),
      /片段 ID 与其他会议冲突/,
    );
    const source = store.resolveEvidence({
      segmentId: original.id,
      quote: original.text,
    });
    assert.equal(source.meetingId, meeting.id);
    assert.equal(source.version, 1);
    store.saveTranscript(meeting.id, 2, [original], {});
  } finally {
    store.close();
  }
});

test("three meetings: propose, continue, complete and history remain local", () => {
  const { store, project, meeting } = fixture();
  try {
    let target: string | null = null;
    for (const [i, change] of ["new", "continue", "complete"].entries()) {
      const m = i ? store.createMeeting(`会议 ${i}`, project.id) : meeting;
      const s = {
        id: randomUUID(),
        start: 0,
        end: 5,
        speaker: "s1",
        text: i === 2 ? "API 迁移已经完成。" : "继续推进 API 迁移。",
      };
      const updated = store.saveTranscript(m.id, 0, [s], {});
      const claim: Claim = {
        kind: "todo",
        text: "API 迁移",
        owner: null,
        due: null,
        evidence: [{ segmentId: s.id, quote: s.text }],
        targetId: target,
        change: change as Claim["change"],
      };
      const a = {
        id: randomUUID(),
        created: new Date().toISOString(),
        version: 1,
        claims: [claim],
        raw: "",
        editedNotes: null,
      };
      updated.analyses = [a];
      store.put("meetings", updated);
      target = store.accept(m.id, a.id, 0).id;
    }
    const records = store.all<RecordItem>("records");
    assert.equal(records.length, 1);
    assert.equal(records[0].status, "complete");
    assert.equal(records[0].history.length, 3);
  } finally {
    store.close();
  }
});
test("PCM chunks are aligned, durable, recoverable and sequence checked", () => {
  const dir = mkdtempSync(join(tmpdir(), "audio-test-")),
    paths = ["mic", "system", "mix"].map((x) => join(dir, `${x}.wav`));
  const r = new Recording(paths, 48000);
  const mic = Buffer.alloc(96000),
    system = Buffer.alloc(96000);
  mic.writeInt16LE(1000, 0);
  system.writeInt16LE(3000, 0);
  r.append(0, mic, system);
  assert.throws(() => r.append(2, mic, system), /顺序/);
  r.close();
  const mixed = readFileSync(paths[2]);
  assert.equal(mixed.readInt16LE(44), 4000);
  assert.equal(mixed.readUInt32LE(40), 96000);
  appendFileSync(paths[2], Buffer.from([1, 2, 3]));
  repairWav(paths[2], 48000);
  assert.equal(readFileSync(paths[2]).readUInt32LE(40), 96002);
});
test("mix preserves solo sources and saturates overlapping peaks, including recovery", () => {
  const dir = mkdtempSync(join(tmpdir(), "mix-level-"));
  const paths = ["mic", "system", "mix"].map((x) => join(dir, `${x}.wav`));
  const mic = Buffer.alloc(10),
    system = Buffer.alloc(10);
  [1200, 0, 30000, -30000, 0].forEach((v, i) => mic.writeInt16LE(v, i * 2));
  [0, -2400, 30000, -30000, 0].forEach((v, i) => system.writeInt16LE(v, i * 2));
  const recording = new Recording(paths, 48000);
  recording.append(0, mic, system);
  recording.close();
  const expected = [1200, -2400, 32767, -32768, 0];
  const samples = () =>
    expected.map((_, i) => readFileSync(paths[2]).readInt16LE(44 + i * 2));
  assert.deepEqual(samples(), expected);
  recoverRecording(paths[0], paths[1], paths[2], 48000);
  assert.deepEqual(samples(), expected);
});

test("backup roundtrip preserves audio, edited transcript and foreign evidence", async () => {
  const { store, library, root, meeting } = fixture();
  try {
    const m = store.saveTranscript(
      meeting.id,
      0,
      [
        {
          id: randomUUID(),
          start: 0,
          end: 1,
          text: "恢复校对内容",
          speaker: "a",
        },
      ],
      { a: "主持人" },
    );
    m.audio = `${m.id}.wav`;
    store.put("meetings", m);
    writeFileSync(
      join(library, "audio", m.audio),
      Buffer.from("audio fixture"),
    );
    const archive = join(root, "backup.tar.gz");
    await backup(store, library, archive);
    const staging = await stageRestore(archive, library);
    const restored = new Store(join(staging, "library.sqlite"));
    assert.deepEqual(restored.get("meetings", m.id), m);
    assert.equal(
      readFileSync(join(staging, "audio", m.audio), "utf8"),
      "audio fixture",
    );
    restored.close();
  } finally {
    store.close();
  }
});
test("restore rejects unexpected archive paths without changing the original library", async () => {
  const { root, library, store, meeting } = fixture();
  try {
    const input = join(root, "input");
    mkdirSync(input);
    writeFileSync(join(input, "unexpected.txt"), "invalid");
    const archive = join(root, "invalid.tar.gz");
    await tar.c({ file: archive, cwd: input, gzip: true }, ["unexpected.txt"]);
    await assert.rejects(() => stageRestore(archive, library), /路径/);
    assert.equal(
      store.get<Meeting>("meetings", meeting.id).title,
      meeting.title,
    );
  } finally {
    store.close();
  }
});
test("crash between source writes rebuilds the mixed track without losing captured microphone samples", () => {
  const root = mkdtempSync(join(tmpdir(), "recovery-"));
  const paths = ["mic", "system", "mixed"].map((n) => join(root, `${n}.wav`));
  const r = new Recording(paths, 48000);
  r.append(0, Buffer.alloc(4), Buffer.alloc(4));
  r.close();
  const tail = Buffer.alloc(4);
  tail.writeInt16LE(2000, 0);
  appendFileSync(paths[0], tail);
  recoverRecording(paths[0], paths[1], paths[2], 48000);
  const mixed = readFileSync(paths[2]);
  assert.equal(mixed.readUInt32LE(40), 8);
  assert.equal(mixed.readInt16LE(48), 2000);
  assert.equal(readFileSync(paths[0]).readUInt32LE(40), 8);
});
test("budget and URL boundaries reject unsafe or impossible requests", () => {
  assert.equal(
    endpoint("https://example.org/v1/", "chat/completions"),
    "https://example.org/v1/chat/completions",
  );
  assert.throws(() => endpoint("http://example.org", "jobs"));
  assert.throws(() => endpoint("https://a:b@example.org", "jobs"));
  assert.deepEqual(batches([1, 2, 3], 2), [[1, 2], [3]]);
  assert.throws(() => batches(["oversize"], 2));
});
test("restart marks in-flight steps as retriable without removing audio", () => {
  const { store, meeting } = fixture();
  const m = {
    ...meeting,
    status: "recording" as const,
    audio: `${meeting.id}.wav`,
  };
  store.put("meetings", m);
  const j: Job = {
    id: randomUUID(),
    meetingId: m.id,
    kind: "transcribe",
    status: "running",
    step: "等待转录",
    error: null,
    remoteId: randomUUID(),
    version: 0,
    created: "now",
  };
  store.put("jobs", j);
  store.recover();
  assert.equal(store.get<Meeting>("meetings", m.id).status, "interrupted");
  assert.equal(store.get<Job>("jobs", j.id).remoteId, j.remoteId);
  assert.equal(store.get<Job>("jobs", j.id).status, "failed");
  store.close();
});
test("failed model output does not persist analysis or official records", async () => {
  const { store, meeting, library } = fixture();
  const m = store.saveTranscript(
    meeting.id,
    0,
    [{ id: randomUUID(), start: 0, end: 1, text: "讨论 API", speaker: "a" }],
    {},
  );
  const services = new Services(
    store,
    join(library, "audio"),
    () => ({
      asrUrl: "http://localhost:8765",
      baseUrl: "https://example.org",
      model: "test",
      contextBudget: 32768,
      consent: true,
    }),
    () => "",
  );
  services.chat = async () => ({
    raw: "{}",
    value: {
      claims: [
        {
          kind: "todo",
          text: "虚构",
          owner: null,
          due: null,
          targetId: null,
          change: "new",
          evidence: [{ segmentId: randomUUID(), quote: "不存在" }],
        },
      ],
    },
  });
  const job = services.start(m.id, "analyze");
  while (services.controllers.size) await new Promise((r) => setTimeout(r, 5));
  assert.equal(store.get<Job>("jobs", job.id).status, "failed");
  assert.equal(store.get<Meeting>("meetings", m.id).analyses.length, 0);
  assert.equal(store.all("records").length, 0);
  store.close();
});
test("library rows are bounded and detail is loaded only for the requested meeting", () => {
  const { store, meeting, project } = fixture();
  try {
    const other = store.createMeeting("Other", project.id);
    meeting.segments = Array.from({ length: 65 }, (_, i) => ({
      id: randomUUID(),
      speaker: i ? "speaker-1" : "unknown",
      start: i,
      end: i + 1,
      text: i ? "private transcript body" : "opening",
    }));
    meeting.analyses = [
      {
        id: randomUUID(),
        created: meeting.created,
        version: 0,
        claims: [],
        raw: "audit",
        editedNotes: "private notes",
      },
    ];
    store.put("meetings", meeting);
    const rows = store.meetingList([]);
    const row = rows.find((r) => r.id === meeting.id)!;
    assert.equal(row.segmentCount, 65);
    assert.equal(row.speakerCount, 1);
    assert.equal(row.duration, 65);
    assert.ok(row.timeline.length <= 32);
    assert.equal(
      row.timeline.reduce((a, b) => a + b, 0),
      65,
    );
    assert.equal(row.firstText, "opening");
    assert.doesNotMatch(
      JSON.stringify(rows),
      /private|audit|segments|analyses/,
    );
    const detail = store.pageData(meeting.id).detail!;
    assert.equal(detail.segments.length, 65);
    assert.equal(detail.analyses[0].editedNotes, "private notes");
    assert.equal(detail.analyses[0].raw, undefined);
    assert.equal(store.pageData(other.id).detail?.id, other.id);
    assert.equal(store.pageData("library").detail, undefined);
    assert.equal(store.pageData(randomUUID()).detail, undefined);
    assert.doesNotMatch(
      JSON.stringify(store.pageData("tracking")),
      /private|audit|segments/,
    );
    assert.equal(
      store.get<Meeting>("meetings", meeting.id).analyses[0].raw,
      "audit",
    );
  } finally {
    store.close();
  }
});
test("cached cards follow rollbacks, external writers and project scopes", () => {
  const { store, meeting, project } = fixture();
  const other = new Store(store.path);
  try {
    const outside = store.createProject("Other");
    const second = store.createMeeting("Second", outside.id);
    const list = () => store.meetingList(store.jobViews());
    const initial = list();
    assert.equal(initial[0].title, meeting.title);
    store.db.exec("BEGIN");
    const pending = { ...meeting, title: "Pending edit" };
    store.put("meetings", pending);
    assert.equal(list()[0].title, "Pending edit");
    store.db.exec("ROLLBACK");
    assert.equal(list()[0].title, meeting.title);
    const external = { ...meeting, title: "External edit" };
    other.put("meetings", external);
    assert.equal(list()[0].title, "External edit");
    assert.deepEqual(
      store.pageData("tracking", project.id).memory?.map((m) => m.id),
      [meeting.id],
    );
    assert.deepEqual(
      store.pageData("tracking", outside.id).memory?.map((m) => m.id),
      [second.id],
    );
    store.deleteMeeting(meeting.id);
    assert.ok(list()[0].deletedAt);
    assert.equal(store.pageData("tracking", project.id).memory?.length, 0);
    assert.ok(store.pageData(meeting.id).detail?.deletedAt);
    store.restoreMeeting(meeting.id);
    assert.equal(list()[0].deletedAt, undefined);
  } finally {
    other.close();
    store.close();
  }
});
test("renderer views omit audit payloads and the revision follows template edits", () => {
  const { store, meeting } = fixture();
  try {
    const created = new Date().toISOString();
    meeting.analyses.push({
      id: randomUUID(),
      created,
      version: 0,
      raw: '{"claims":[]}',
      editedNotes: null,
      claims: [],
    });
    store.put("meetings", meeting);
    const job: Job = {
      id: randomUUID(),
      meetingId: meeting.id,
      kind: "analyze",
      status: "complete",
      step: "完成",
      error: null,
      remoteId: null,
      version: 0,
      created,
      snapshot: store.snapshot(meeting),
      checkpoint: ['{"claims":[]}'],
      visualSnapshot: { revision: 1, frames: [] },
    };
    store.put("jobs", job);
    const revision = store.revision();
    const { snapshot, checkpoint, visualSnapshot, ...light } = job;
    assert.deepEqual(store.jobViews(), [light]);
    assert.equal("raw" in store.meetingViews()[0].analyses[0], false);
    // Views are reads; the database keeps everything for on-demand requests.
    assert.equal(store.revision(), revision);
    assert.equal(
      store.get<Meeting>("meetings", meeting.id).analyses[0].raw,
      '{"claims":[]}',
    );
    assert.deepEqual(store.get<Job>("jobs", job.id), job);
    assert.ok(snapshot && checkpoint && visualSnapshot);
    store.saveTemplate("周报", "模板也属于界面状态");
    assert.notEqual(store.revision(), revision);
  } finally {
    store.close();
  }
});
test("ambient writes leave the library revision alone, including during capture", () => {
  const { store } = fixture();
  try {
    const revision = store.revision();
    const { id: sessionId, startedAt } =
      store.createAmbientSession(ambientDefaults);
    const candidate = {
      id: randomUUID(),
      sessionId,
      startedAt,
      endedAt: null,
      signals: ["call"],
      confirmedAt: null,
      meetingId: null,
      bufferStart: null,
      bufferEnd: null,
    };
    store.putAmbientCandidate({ ...candidate, status: "candidate" });
    store.putAmbientCandidate({ ...candidate, status: "ignored" });
    assert.equal(store.revision(), revision);
    store.db.exec(`
      INSERT INTO ambient_clips VALUES ('clip', '{}');
      INSERT INTO ambient_frames VALUES ('frame', '{}');
      INSERT INTO ambient_transcripts VALUES ('transcript', '{}');
      INSERT INTO ambient_events VALUES ('event', '{}');
      INSERT INTO ambient_event_summaries VALUES ('2026-01-01', '{}');
      INSERT INTO meta VALUES ('ambientStoppedShift', 'test');
    `);
    store.finishAmbientSession(sessionId);
    assert.equal(store.revision(), revision);
    const summary = store.summaryRevision("2026-01-01");
    store.db.exec(
      `INSERT INTO ambient_daily_summaries VALUES ('test', '{"date":"2026-01-01"}')`,
    );
    assert.notEqual(store.summaryRevision("2026-01-01"), summary);
    assert.notEqual(
      store.summaryRevision("2026-01-02"),
      store.summaryRevision("2026-01-01"),
    );
    assert.equal(store.revision(), revision);
  } finally {
    store.close();
  }
});
test("media membership is scoped by type and invalidated by local and external edits", () => {
  const { store, meeting } = fixture();
  const other = new Store(store.path);
  try {
    const audio = `${randomUUID()}.wav`,
      current = `${randomUUID()}.jpg`,
      historical = `${randomUUID()}.jpg`;
    assert.equal(store.hasMeetingMedia("audio", audio), false);
    store.put("meetings", {
      ...meeting,
      audio,
      video: { frames: [{ file: current }] },
      analyses: [{ visual: { frames: [{ file: historical }] } }],
    } as Meeting);
    assert.equal(store.hasMeetingMedia("audio", audio), true);
    assert.equal(store.hasMeetingMedia("frames", audio), false);
    assert.equal(store.hasMeetingMedia("frames", current), true);
    assert.equal(store.hasMeetingMedia("frames", historical), true);
    other.put("meetings", meeting);
    assert.equal(store.hasMeetingMedia("audio", audio), false);
    assert.equal(store.hasMeetingMedia("frames", current), false);
    assert.equal(store.hasMeetingMedia("frames", historical), false);
  } finally {
    other.close();
    store.close();
  }
});
test("library revisions track committed SQL edits independently of reads", () => {
  const { store } = fixture();
  try {
    let revision = store.revision();
    store.db.exec("BEGIN; DELETE FROM meetings; ROLLBACK");
    assert.equal(store.revision(), revision);
    for (const sql of [
      "UPDATE meetings SET data=json_set(data, '$.title', 'edited')",
      "DELETE FROM projects",
      "INSERT INTO jobs VALUES ('job','{}')",
      "INSERT INTO records VALUES ('record','{}')",
    ]) {
      store.db.exec(sql);
      assert.notEqual(store.revision(), revision);
      revision = store.revision();
      assert.equal(store.revision(), revision);
    }
  } finally {
    store.close();
  }
});
test("the renderer detects other writers and a reopened library", () => {
  const { store } = fixture();
  const other = new Store(store.path);
  try {
    const revision = store.revision();
    other.createProject("另一连接写入");
    assert.notEqual(store.revision(), revision);
  } finally {
    other.close();
    store.close();
  }
  const first = new Store(store.path);
  const beforeRestore = first.revision();
  first.close();
  const reopened = new Store(store.path);
  try {
    assert.notEqual(reopened.revision(), beforeRestore);
  } finally {
    reopened.close();
  }
});
