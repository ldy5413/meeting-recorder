import type { Activity, ActivityKind } from "./ambient-calendar";

type Category =
  | ActivityKind
  | "development"
  | "communication"
  | "documents"
  | "browsing"
  | "mixed";
export interface ActivityEvent {
  id: string;
  start: number;
  end: number;
  category: Category;
  activityIds: string[];
  apps: string[];
  titles: string[];
  meetingId?: string;
  meetingTitle?: string;
  meetingRange?: [number, number];
  excerpt?: string;
  meetingFact?: string;
  canSummarize?: boolean;
  summary?: { title: string; text: string };
}

const minimum = 15 * 60_000;
function category(app: string): Category {
  if (
    /^(orca|code|cursor|devenv|pycharm64|windowsterminal|powershell|idea64|webstorm64|cmd)$/i.test(
      app,
    )
  )
    return "development";
  if (/^(msedge|chrome|firefox|brave|arc)$/i.test(app)) return "browsing";
  if (/^(slack|ms-teams|teams|wechat|weixin|outlook|lark|discord)$/i.test(app))
    return "communication";
  if (/^(winword|excel|powerpnt|wps|notion|onenote)$/i.test(app))
    return "documents";
  return "active";
}

// A quick-switch calendar row may have no title/app left. Recover context
// from the original observations and weight by time, not screenshot count.
function context(items: Activity[]) {
  const apps = new Map<string, number>();
  const titles = new Map<string, number>();
  const kinds = new Map<Category, number>();
  function add<T>(map: Map<T, number>, key: T, ms: number) {
    map.set(key, (map.get(key) ?? 0) + ms);
  }
  const ranked = <T>(map: Map<T, number>) =>
    [...map.keys()].sort((a, b) => map.get(b)! - map.get(a)!);
  let excerpt: string | undefined;
  for (const a of items) {
    if (a.kind !== "active" && a.kind !== "call") {
      if (a.kind !== "quiet" && a.kind !== "idle" && a.kind !== "candidate")
        add(kinds, a.kind, a.end - a.start);
      continue;
    }
    for (const { audio, transcript } of a.evidence) {
      if (!audio?.activity) continue;
      const { app, title } = audio.activity;
      const ms = Math.max(
        1,
        Date.parse(audio.endedAt) - Date.parse(audio.startedAt),
      );
      add(kinds, a.kind === "call" ? "call" : category(app ?? ""), ms);
      if (app) add(apps, app, ms);
      if (title?.trim()) add(titles, title.trim(), ms);
      if (transcript?.status === "complete" && transcript.text.trim())
        excerpt ??= transcript.text.trim().slice(0, 120);
    }
  }
  const first = ranked(kinds)[0] ?? items[0].kind;
  const total = [...kinds.values()].reduce((a, b) => a + b, 0);
  const mixed = kinds.size > 1 && kinds.get(first)! < total * 0.6;
  return {
    category: mixed ? ("mixed" as const) : first,
    apps: ranked(apps).slice(0, 5),
    titles: ranked(titles).slice(0, 8),
    excerpt,
  };
}

function task(a: Activity) {
  if (a.kind === "meeting") return `meeting:${a.id}`;
  if (a.kind !== "active") return a.kind;
  const { category: kind, titles, apps } = context([a]);
  // VS Code/Cursor: editing a new file in the same workspace isn't a new task.
  const project = titles
    .map((t) => t.match(/ - (.+?) - (?:Visual Studio Code|Cursor)$/i)?.[1])
    .find(Boolean);
  if (kind === "development" && project) return `${kind}:${project}`;
  if (kind === "mixed") return `mixed:${project ?? apps.sort().join("|")}`;
  if (kind === "documents" || kind === "browsing")
    return `${kind}:${titles[0] ?? ""}`;
  return kind === "active" ? `active:${apps[0] ?? ""}` : kind;
}

type Run = { key: string; items: Activity[]; start: number; end: number };
function append(target: Run, next: Run) {
  target.items.push(...next.items);
  target.end = Math.max(target.end, next.end);
}

function canJoinIdle(group: Run) {
  return (
    group.key !== "idle" &&
    !group.items.some((a) => a.kind === "meeting" || a.kind === "candidate")
  );
}

// Only split when a different task lasts, not at a wall-clock quarter hour.
function partition(runs: Run[]) {
  const groups: Run[] = [];
  for (let i = 0; i < runs.length; i++) {
    const run = runs[i];
    // Bridge short detours (docs, messaging, waiting) back to the same task.
    while (i + 1 < runs.length) {
      let j = i + 1;
      while (
        j < runs.length &&
        runs[j].key !== run.key &&
        runs[j].end - run.end < minimum
      )
        j++;
      if (runs[j]?.key !== run.key || runs[j].start - run.end >= minimum) break;
      while (i < j) append(run, runs[++i]);
    }
    groups.push(run);
  }
  const out: Run[] = [];
  for (const run of groups) {
    const last = out.at(-1);
    if (last && (last.end - last.start < minimum || last.key === run.key)) {
      if (run.end - run.start >= minimum) last.key = run.key;
      append(last, run);
    } else out.push(run);
  }
  const tail = out.at(-1);
  if (tail && out.length > 1 && tail.end - tail.start < minimum) {
    out.pop();
    append(out.at(-1)!, tail);
  }
  return out;
}

export function activityEvents(activities: Activity[]): ActivityEvent[] {
  const events: ActivityEvent[] = [];
  let runs: Run[] = [];
  let session: string | undefined;
  function emit({ items, start, end }: Run) {
    const meeting = items.find(
      (a) => a.kind === "meeting" && a.end - a.start >= (end - start) / 2,
    );
    const info = context(items);
    events.push({
      id: items[0].id,
      start,
      end,
      activityIds: items.map((a) => a.id),
      ...info,
      ...(meeting && {
        category: "meeting",
        meetingId: meeting.evidence[0].meetingId,
        meetingTitle: meeting.title,
        meetingRange: [meeting.start, meeting.end],
      }),
    });
  }
  function flush() {
    // Group work before joining across idle, so idle time cannot make a short
    // task pass the 15-minute threshold or change the identity of a meeting.
    const groups: Run[] = [];
    let start = 0;
    for (let i = 0; i <= runs.length; i++) {
      if (i < runs.length && runs[i].key !== "idle") continue;
      const work = partition(runs.slice(start, i));
      const left = groups.at(-1);
      if (start > 0) {
        const idle = runs[start - 1];
        if (
          left &&
          work.length &&
          idle.end - idle.start < minimum &&
          canJoinIdle(left) &&
          canJoinIdle(work[0])
        ) {
          append(left, idle);
          append(left, work.shift()!);
        } else groups.push(idle);
      }
      groups.push(...work);
      start = i + 1;
    }
    for (const group of groups) emit(group);
    runs = [];
    session = undefined;
  }
  for (const a of activities) {
    const first = a.evidence[0];
    const source =
      first.audio?.sessionId ??
      first.frame?.sessionId ??
      first.event?.sessionId ??
      first.candidate?.sessionId;
    const next = { key: task(a), start: a.start, end: a.end, items: [a] };
    if (
      ((a.kind === "quiet" || a.kind === "idle") &&
        a.end - a.start >= minimum) ||
      !["active", "call", "quiet", "idle", "meeting", "candidate"].includes(
        a.kind,
      )
    ) {
      flush();
      emit(next);
      continue;
    }
    let last = runs.at(-1);
    if (
      last &&
      (a.start - last.end >= 15_000 ||
        (session && source && session !== source) ||
        (a.kind === "idle" && !canJoinIdle(last)) ||
        (last.key === "idle" &&
          (a.kind === "meeting" || a.kind === "candidate")))
    ) {
      flush();
      last = undefined;
    }
    session = source ?? session;
    if (next.key === "development") {
      const project = runs.findLast((r) => r.key.startsWith("development:"));
      if (project && next.start - project.end < minimum) next.key = project.key;
    }
    // Meeting/candidate annotations are parallel to the capture, not extra time.
    if (
      last &&
      (last.key === next.key ||
        last.key === "candidate" ||
        (a.kind === "candidate" && a.start < last.end) ||
        (last.key.startsWith("meeting:") && a.start < last.end))
    ) {
      if (last.key === "candidate") last.key = next.key;
      append(last, next);
    } else runs.push(next);
  }
  flush();
  return events;
}
