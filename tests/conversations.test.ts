import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Store } from "../electron/store";
import { Services } from "../electron/services";
import { backup, stageRestore } from "../electron/backup";
import type { Answer, AskTurn } from "../shared/types";

const scope = { projectId: randomUUID(), meetingId: null, from: "", to: "" };
const answer: Answer = {
  text: "周四上线",
  coverage: "单场",
  evidence: [{ segmentId: randomUUID(), quote: "周四上线" }],
};

test("saved conversations survive reopening and library backup without changing legacy libraries", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "test-ask-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const library = join(root, "library");
  mkdirSync(join(library, "audio"), { recursive: true });
  const path = join(library, "library.sqlite");
  const id = randomUUID();
  let store = new Store(path);
  store.db.exec("DROP TABLE ask_turns");
  const archive = join(root, "library.tar.gz");
  await backup(store, library, archive);
  await stageRestore(archive, library);
  store.close();
  store = new Store(path);
  await store.conversations.send(
    id,
    scope,
    "上线日期",
    true,
    async () => answer,
  );
  store.close();
  store = new Store(path);
  const saved = store.conversations.open(id);
  assert.equal(saved[0].question, "上线日期");
  assert.deepEqual(saved[0].answer, answer);
  assert.equal(saved[0].full, true);
  await backup(store, library, archive);
  store.close();
  const restored = new Store(
    join(await stageRestore(archive, library), "library.sqlite"),
  );
  assert.deepEqual(restored.conversations.open(id), saved);
  assert.equal(restored.conversations.list()[0].title, "上线日期");
  restored.close();
});

test("immutable scope, interrupted turns, late answers and deletion are isolated", async (t) => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const chats = store.conversations;
  const id = randomUUID();
  let done!: (a: Answer) => void;
  const first = chats.send(
    id,
    scope,
    "第一问",
    false,
    () =>
      new Promise((resolve) => {
        done = resolve;
      }),
  );
  assert.equal(chats.open(id)[0].answer, null);
  await assert.rejects(
    chats.send(id, scope, "重复", false, async () => answer),
    /等待/,
  );
  await assert.rejects(
    chats.send(
      id,
      { ...scope, to: "2026-01-01" },
      "日期",
      false,
      async () => answer,
    ),
    /范围/,
  );
  await assert.rejects(
    chats.send(
      id,
      { ...scope, projectId: randomUUID() },
      "其他项目",
      false,
      async () => answer,
    ),
    /范围/,
  );
  const other = randomUUID();
  await chats.send(other, scope, "第二段对话", false, async (history) => {
    assert.deepEqual(history, []);
    return answer;
  });
  chats.delete(id);
  done(answer);
  await first;
  assert.deepEqual(chats.open(id), []);
  assert.equal(chats.list().length, 1);
  await assert.rejects(
    chats.send(other, scope, "失败", false, async () => {
      throw new Error("failed");
    }),
    /failed/,
  );
  assert.equal(chats.open(other)[1].error, "failed");
  void chats.send(other, scope, "中断", false, () => new Promise(() => {}));
  store.recover();
  assert.match(chats.open(other)[2].error!, /中断/);
  await chats.send(other, scope, "重试", false, async (history) => {
    assert.equal(history.length, 1);
    return answer;
  });
  assert.equal(chats.list()[0].count, 4);
});

test("follow-ups use current citations, nearby speech and bounded context without a rewrite request", async (t) => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const project = store.createProject("测试");
  const m = store.createMeeting("评审", project.id);
  const segments = [
    "Orion 定在周四上线。",
    "由李工跟进。",
    "下个议题。",
    "Orion 的交付清单还需确认。",
  ].map((text, i) => ({
    id: randomUUID(),
    speaker: "s",
    start: i,
    end: i + 1,
    text,
  }));
  const saved = store.saveTranscript(m.id, 0, segments, {});
  const services = new Services(
    store,
    "",
    () => ({
      baseUrl: "http://localhost",
      asrUrl: "http://localhost",
      consent: true,
      model: "mock",
      contextBudget: 12000,
    }),
    () => "",
  );
  let calls = 0;
  services.chat = async (system, data: any) => {
    calls++;
    assert.match(system, /不能作为证据/);
    assert.equal(data.history.length, 3);
    assert.equal(data.history[0].question, "Orion 2");
    assert.deepEqual(
      data.segments.map((s: any) => s.id),
      [segments[0].id, segments[1].id, segments[3].id],
    );
    const value = {
      text: "李工",
      evidence: [{ segmentId: segments[1].id, quote: "李工" }],
    };
    return { raw: JSON.stringify(value), value };
  };
  const thread = randomUUID();
  const bound = { ...scope, projectId: project.id };
  for (let n = 0; n < 5; n++)
    await store.conversations.send(
      thread,
      bound,
      `Orion ${n}`,
      false,
      async () => ({
        ...answer,
        evidence: [{ segmentId: segments[0].id, quote: "周四上线" }],
      }),
    );
  const ask = (history: AskTurn[]) =>
    services.ask("那负责人是谁？", project.id, null, "", "", { history });
  const result = await store.conversations.send(
    thread,
    bound,
    "那负责人是谁？",
    false,
    ask,
  );
  assert.equal(result.text, "李工");
  const unrelated = await services.ask(
    "独立财务预算",
    project.id,
    null,
    "",
    "",
    { history: store.conversations.open(thread) },
  );
  assert.deepEqual(unrelated.evidence, []);
  assert.equal(calls, 1);
  store.saveTranscript(
    m.id,
    saved.version,
    segments.map((s) => ({ ...s, text: "无关的修订。" })),
    {},
  );
  const empty = await ask(store.conversations.open(thread));
  assert.deepEqual(empty.evidence, []);
  assert.equal(calls, 1);
});
