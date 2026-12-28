import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import {
  AskScopeSchema,
  EvidenceSchema,
  Id,
  type Answer,
  type AskScope,
  type AskThread,
  type AskTurn,
} from "../shared/types";

const rowSchema = z.object({
  id: Id,
  thread: Id,
  scope: z
    .string()
    .transform((value) => AskScopeSchema.parse(JSON.parse(value))),
  question: z.string().min(1).max(4000),
  full: z.number().int().min(0).max(1).transform(Boolean),
  created: z.string().datetime(),
  answer: z
    .string()
    .transform((value) =>
      z
        .object({
          text: z.string(),
          coverage: z.string(),
          evidence: z.array(EvidenceSchema),
        })
        .parse(JSON.parse(value)),
    )
    .nullable(),
  error: z.string().nullable(),
});

export function validateConversations(db: DatabaseSync) {
  if (
    !db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='ask_turns'",
      )
      .get()
  )
    return;
  for (const row of db.prepare("SELECT * FROM ask_turns").iterate())
    rowSchema.parse(row);
  if (
    db
      .prepare(
        "SELECT thread FROM ask_turns GROUP BY thread HAVING count(DISTINCT scope)>1",
      )
      .get()
  )
    throw new Error("对话范围不一致");
}

export class Conversations {
  constructor(private db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS ask_turns(
      id TEXT PRIMARY KEY, thread TEXT NOT NULL, scope TEXT NOT NULL,
      question TEXT NOT NULL, full INTEGER NOT NULL, created TEXT NOT NULL,
      answer TEXT, error TEXT);
      CREATE INDEX IF NOT EXISTS ask_thread ON ask_turns(thread);`);
  }
  recover() {
    this.db
      .prepare(
        "UPDATE ask_turns SET error=? WHERE answer IS NULL AND error IS NULL",
      )
      .run("上次回答已中断，请重试");
  }
  list(): AskThread[] {
    return this.db
      .prepare(
        `SELECT thread AS id, scope, substr(question,1,80) AS title, updated, count
      FROM ask_turns JOIN (SELECT min(rowid) AS first, max(rowid) AS last, max(created) AS updated, count(*) AS count FROM ask_turns GROUP BY thread)
      ON ask_turns.rowid=first ORDER BY last DESC`,
      )
      .all()
      .map(
        ({ scope, ...row }) =>
          ({
            ...row,
            ...AskScopeSchema.parse(JSON.parse(scope as string)),
          }) as AskThread,
      );
  }
  open(thread: string): AskTurn[] {
    return this.db
      .prepare("SELECT * FROM ask_turns WHERE thread=? ORDER BY rowid")
      .all(thread)
      .map((row) => {
        const { scope, thread, ...turn } = rowSchema.parse(row);
        return turn;
      });
  }
  delete(thread: string) {
    this.db.prepare("DELETE FROM ask_turns WHERE thread=?").run(thread);
  }
  async send(
    thread: string,
    scope: AskScope,
    question: string,
    full: boolean,
    respond: (history: AskTurn[]) => Promise<Answer>,
  ) {
    const key = JSON.stringify(AskScopeSchema.parse(scope));
    if (
      !!scope.projectId === !!scope.meetingId ||
      (scope.from && scope.to && scope.from > scope.to)
    )
      throw new Error("对话范围不一致");
    const last = this.db
      .prepare(
        "SELECT scope,answer IS NULL AND error IS NULL AS pending FROM ask_turns WHERE thread=? ORDER BY rowid DESC LIMIT 1",
      )
      .get(thread);
    if (last && last.scope !== key) throw new Error("对话范围不一致");
    if (last?.pending) throw new Error("请等待当前回答完成");
    const history = this.db
      .prepare(
        "SELECT * FROM ask_turns WHERE thread=? AND answer IS NOT NULL ORDER BY rowid DESC LIMIT 3",
      )
      .all(thread)
      .reverse()
      .map((row) => rowSchema.parse(row));
    const id = randomUUID();
    this.db
      .prepare(
        "INSERT INTO ask_turns(id,thread,scope,question,full,created) VALUES (?,?,?,?,?,?)",
      )
      .run(id, thread, key, question, Number(full), new Date().toISOString());
    try {
      const answer = await respond(history);
      // An in-flight request must never recreate a deleted conversation.
      this.db
        .prepare("UPDATE ask_turns SET answer=? WHERE id=?")
        .run(JSON.stringify(answer), id);
      return answer;
    } catch (error) {
      this.db
        .prepare("UPDATE ask_turns SET error=? WHERE id=?")
        .run(error instanceof Error ? error.message : String(error), id);
      throw error;
    }
  }
}
