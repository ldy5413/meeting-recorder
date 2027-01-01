import { analysisIsStale } from "./minutes";
import type {
  MemoryAnalysis,
  Claim,
  MemoryMeeting,
  RecordItem,
  State,
  VisualFrame,
} from "./types";

type Library = Pick<State, "records" | "projects"> & {
  meetings: MemoryMeeting[];
};
export type Source = { meetingId: string; analysisId: string; index: number };
export type MemoryEvent = RecordItem["history"][number] & {
  key: string;
  source?: Source;
  verified?: boolean;
  frames?: VisualFrame[];
  owner?: string | null;
  due?: string | null;
};
export interface MemoryItem {
  id: string;
  projectId: string;
  kind: RecordItem["kind"];
  text: string;
  status: RecordItem["status"];
  owner: string | null;
  due: string | null;
  events: MemoryEvent[];
  latest: MemoryEvent;
  display: MemoryEvent;
  verified?: RecordItem;
  follow: boolean;
  correction?: string;
  conflict: boolean;
  quiet: boolean;
}
export const meetingDate = (m: MemoryMeeting) => m.occurredAt ?? m.created;
export function currentAnalysis(m: MemoryMeeting) {
  const a = m.analyses.at(-1);
  return !m.deletedAt && a && !analysisIsStale(m, a) ? a : undefined;
}
// A synthesis correction can change the meaning or scope of an action. Its
// original change, owner and due fields no longer have reliable support.
export function hasReview(a: MemoryAnalysis, index: number) {
  return (
    a.minutes?.at(-1)?.resolutions?.some((r) => r.sourceIndex === index) ??
    false
  );
}
const title = (s: string) =>
  s
    .trim()
    .replace(/\s+/g, " ")
    .replace(/[。.]$/, "");
// Give legacy claims targetable UUIDs without rewriting the library. Reuse an
// earlier analysis identity only for an unambiguous match on the same source.
function claimId(m: MemoryMeeting, a: MemoryAnalysis, index: number) {
  const c = a.claims[index];
  const segment = c.evidence.find((e) => e.segmentId)?.segmentId;
  for (const prev of m.analyses) {
    if (prev === a) break;
    const same = (other: Claim) =>
      other.kind === c.kind &&
      other.evidence.some((e) => e.segmentId === segment);
    const hits = prev.claims.filter(same);
    if (segment && hits.length === 1 && a.claims.filter(same).length === 1) {
      a = prev;
      index = prev.claims.indexOf(hits[0]);
      break;
    }
  }
  const n = (parseInt(a.id.slice(-8), 16) ^ index) >>> 0;
  return a.id.slice(0, -8) + n.toString(16).padStart(8, "0");
}

export function projectMemory(state: Library, scope = ""): MemoryItem[] {
  const projects = new Map(state.projects.map((p) => [p.id, p]));
  const meetings = state.meetings
    .filter((m) => m.projectId && (!scope || m.projectId === scope))
    .sort((a, b) => Date.parse(meetingDate(a)) - Date.parse(meetingDate(b)));
  const byId = new Map(meetings.map((m) => [m.id, m]));
  const groups = new Map<
    string,
    {
      id: string;
      projectId: string;
      kind: RecordItem["kind"];
      events: MemoryEvent[];
      verified?: RecordItem;
    }
  >();
  const aliases = new Map<string, string>();
  const exact = new Map<string, string>();
  function match(
    project: string,
    kind: string,
    text: string,
    owner?: string | null,
    due?: string | null,
  ) {
    return JSON.stringify([
      project,
      kind,
      title(text),
      owner ?? null,
      due ?? null,
    ]);
  }
  for (const r of state.records) {
    if (scope && r.projectId !== scope) continue;
    const events = r.history.map((h, i) => {
      const m = byId.get(h.meetingId);
      return {
        ...h,
        at: m ? meetingDate(m) : h.at,
        key: `verified:${r.id}:${i}`,
        verified: true,
        ...(i === r.history.length - 1 ? { owner: r.owner, due: r.due } : {}),
      };
    });
    groups.set(r.id, {
      id: r.id,
      projectId: r.projectId,
      kind: r.kind,
      events,
      verified: r,
    });
    if (r.status === "open")
      exact.set(match(r.projectId, r.kind, r.text, r.owner, r.due), r.id);
  }
  const dates = new Map<string, number[]>();
  for (const m of meetings) {
    const a = currentAnalysis(m),
      projectId = m.projectId!;
    if (!a) continue;
    if (!dates.has(projectId)) dates.set(projectId, []);
    dates.get(projectId)!.push(Date.parse(meetingDate(m)));
    a.claims.forEach((c, index) => {
      const kind = c.kind;
      if (
        (kind !== "todo" && kind !== "decision") ||
        a.acceptedIndices?.includes(index) ||
        hasReview(a, index) ||
        !c.evidence.some((e) => e.segmentId)
      )
        return;
      const own = claimId(m, a, index);
      const fingerprint = match(projectId, kind, c.text, c.owner, c.due);
      const previous = groups.get(exact.get(fingerprint) ?? "");
      const last = previous?.events.at(-1);
      const closed =
        last && (last.change === "complete" || last.change === "replace");
      const target = c.targetId
        ? (aliases.get(c.targetId) ?? c.targetId)
        : closed
          ? undefined
          : previous?.id;
      const id = target ?? own;
      const group = groups.get(id) ??
        groups.get(own) ?? {
          id: own,
          projectId,
          kind,
          events: [] as MemoryEvent[],
        };
      if (group.projectId !== projectId || group.kind !== kind) return;
      groups.set(group.id, group);
      aliases.set(own, group.id);
      if (c.change === "new" || c.change === "continue")
        exact.set(fingerprint, group.id);
      const stale =
        c.targetId &&
        a.recordVersions &&
        a.recordVersions[c.targetId] !== (group.verified?.version ?? 0);
      group.events.push({
        meetingId: m.id,
        at: meetingDate(m),
        key: `${a.id}:${index}`,
        text: c.text,
        change: c.change,
        owner: c.owner,
        due: c.due,
        evidence: c.evidence,
        frames: a.visual?.frames,
        source:
          stale ||
          (c.targetId && !groups.has(id)) ||
          (!c.targetId && group.verified)
            ? undefined
            : { meetingId: m.id, analysisId: a.id, index },
      });
    });
  }
  const items: MemoryItem[] = [];
  for (const { id, kind, projectId, events, verified } of groups.values()) {
    if (!events.length) continue;
    const pref = projects.get(projectId)?.memory?.[id];
    events.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    const latest = events.at(-1)!;
    const confirmed = events.find(
      (e) => e.key === `verified:${id}:${(verified?.history.length ?? 0) - 1}`,
    );
    const protectedChange =
      !!verified &&
      !latest.verified &&
      (latest.change === "replace" ||
        (kind === "decision" && title(latest.text) !== title(verified.text)) ||
        (latest.owner && verified.owner && latest.owner !== verified.owner) ||
        (latest.due && verified.due && latest.due !== verified.due));
    const conflict = !!protectedChange && pref?.dismiss !== latest.key;
    const display =
      confirmed && (protectedChange || latest.verified) ? confirmed : latest;
    const status =
      verified && display.verified
        ? verified.status
        : latest.change === "complete" && kind === "todo"
          ? "complete"
          : latest.change === "replace"
            ? "replaced"
            : (verified?.status ?? "open");
    items.push({
      id,
      projectId,
      kind,
      events,
      latest,
      display,
      verified,
      follow: !!pref?.follow,
      correction: pref?.correction,
      conflict,
      status,
      quiet:
        status === "open" &&
        kind === "todo" &&
        (dates.get(projectId)?.at(-3) ?? 0) > Date.parse(latest.at),
      text: pref?.correction ?? display.text,
      owner: display.owner ?? null,
      due: display.due ?? null,
    });
  }
  return items.sort(
    (a, b) => Date.parse(b.latest.at) - Date.parse(a.latest.at),
  );
}
export function agenda(items: MemoryItem[]) {
  return items
    .filter((i) => i.kind === "todo" && i.status === "open")
    .sort(
      (a, b) =>
        Number(b.follow) - Number(a.follow) ||
        Number(a.quiet) - Number(b.quiet),
    );
}
