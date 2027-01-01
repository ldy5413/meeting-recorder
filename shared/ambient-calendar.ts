import type { AmbientTimelineBlock as Block } from "./ambient";

export type ActivityKind =
  | "active"
  | "call"
  | "quiet"
  | "idle"
  | "locked"
  | "pause"
  | "excluded"
  | "changed"
  | "still"
  | "unknown"
  | "meeting"
  | "candidate";
export interface Activity {
  id: string;
  kind: ActivityKind;
  start: number;
  end: number;
  app?: string;
  apps?: string[];
  title?: string;
  evidence: Block[];
}

// Earlier versions have no input observations. Compare displays independently;
// never count a changing screen (including remote work) as keyboard activity.
export function screenChanged(before: Uint8Array, after: Uint8Array) {
  if (!before.length || before.length !== after.length) return undefined;
  let count = 0;
  for (let i = 0; i < before.length; i += 4) {
    if (
      Math.abs(before[i] - after[i]) > 16 ||
      Math.abs(before[i + 1] - after[i + 1]) > 16 ||
      Math.abs(before[i + 2] - after[i + 2]) > 16
    )
      count++;
  }
  return count > (before.length / 4) * 0.02;
}

function bucket(sessionId: string, at: number) {
  return `${sessionId}:${Math.floor(at / 600_000)}`;
}

export function activityCalendar(blocks: Block[]): Activity[] {
  const changes = new Map<string, boolean>();
  for (const { frame } of blocks) {
    if (frame?.changed === undefined) continue;
    const key = bucket(frame.sessionId, Date.parse(frame.capturedAt));
    changes.set(key, !!changes.get(key) || frame.changed);
  }
  const calendar: Activity[] = [];
  let previous: Activity | undefined;
  let session: string | undefined;
  for (const block of blocks) {
    const { audio, frame, event } = block;
    const start = Date.parse(block.startedAt);
    const end = block.endedAt
      ? Math.max(start, Date.parse(block.endedAt))
      : start;
    const id =
      audio?.sessionId ??
      frame?.sessionId ??
      event?.sessionId ??
      block.transcript?.sessionId;
    const observation = audio?.activity;
    let kind: ActivityKind;
    if (block.kind === "meeting" || block.kind === "candidate") {
      previous = undefined;
      calendar.push({
        id: block.id,
        kind: block.kind,
        start,
        end,
        title: block.title,
        evidence: [block],
      });
      continue;
    }
    if (event) {
      // Diagnostics are not activity boundaries, even if a screenshot failed.
      if (event.kind === "error") continue;
      if (event.kind === "resume" || event.kind === "included") {
        if (previous) previous.evidence.push(block);
        previous = undefined;
        continue;
      }
      kind = event.kind;
    } else if (observation) {
      kind = observation.call
        ? "call"
        : observation.idleSeconds >= 60
          ? "quiet"
          : "active";
    } else {
      const changed = changes.get(bucket(id ?? "", start));
      kind = changed === undefined ? "unknown" : changed ? "changed" : "still";
    }
    // A frame can precede the first audio chunk by a few milliseconds.
    const adjacent =
      previous && session === id && start - previous.end < 15_000;
    if (
      adjacent &&
      previous &&
      frame &&
      ["call", "active", "quiet"].includes(previous.kind)
    ) {
      previous.evidence.push(block);
      continue;
    }
    const app = observation?.app;
    const title = observation?.title;
    if (
      adjacent &&
      previous &&
      !event &&
      previous.evidence.every((b) => b.frame)
    ) {
      Object.assign(previous, { kind, app, title });
    }
    if (
      adjacent &&
      previous &&
      !event &&
      previous.kind === kind &&
      (frame ||
        kind === "call" ||
        kind === "quiet" ||
        (previous.app === app && previous.title === title))
    ) {
      if (
        !frame &&
        (kind === "call" || kind === "quiet") &&
        previous.app !== app
      )
        previous.app = undefined;
      previous.end = Math.max(previous.end, end);
      previous.evidence.push(block);
    } else {
      previous = {
        id: block.id,
        kind,
        start,
        end,
        app,
        title,
        evidence: [block],
      };
      session = id;
      calendar.push(previous);
    }
  }
  // Keep sustained tasks intact, but collect rapid app/tab switches in short runs.
  const result: Activity[] = [];
  let run: Activity | undefined;
  for (const item of calendar) {
    if (
      item.kind !== "active" ||
      !item.app ||
      item.end - item.start >= 180_000
    ) {
      run = undefined;
    } else {
      const source = (a: Activity) =>
        a.evidence[0].audio?.sessionId ?? a.evidence[0].frame?.sessionId;
      if (
        run &&
        source(run) === source(item) &&
        item.start - run.end < 15_000 &&
        item.end - run.start <= 900_000
      ) {
        run.apps = [...new Set([...(run.apps ?? [run.app!]), item.app])];
        run.app = run.title = undefined;
        run.end = item.end;
        run.evidence.push(...item.evidence);
        continue;
      }
      run = item;
    }
    result.push(item);
  }
  return result;
}
