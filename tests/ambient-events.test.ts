import test from "node:test";
import assert from "node:assert/strict";
import { activityCalendar, type Activity } from "../shared/ambient-calendar";
import { activityEvents } from "../shared/ambient-events";

const minute = 60_000;
function activity(
  start: number,
  end: number,
  app: string,
  title?: string,
  kind: Activity["kind"] = "active",
): Activity {
  const id = `${kind}-${start}`;
  return {
    id,
    start: start * minute,
    end: end * minute,
    app,
    title,
    kind,
    evidence: [
      {
        id,
        kind: "audio",
        startedAt: new Date(start * minute).toISOString(),
        endedAt: new Date(end * minute).toISOString(),
        title: "",
        detail: "",
        audio: {
          id,
          sessionId: "s",
          file: "unused",
          sequence: start,
          bytes: 1,
          retained: false,
          vad: "unknown",
          startedAt: new Date(start * minute).toISOString(),
          endedAt: new Date(end * minute).toISOString(),
          activity: { app, title, idleSeconds: 0, call: kind === "call" },
        },
      },
    ],
  };
}

test("five errands, two hours of development across apps, then a meeting; no buckets or lost detail", () => {
  const list = [
    ...["WeChat", "Outlook", "Calendar", "Chrome", "Notion"].map((app, i) =>
      activity(7 + i * 3, 10 + i * 3, app),
    ),
    activity(22, 52, "Code", "view.tsx - Atlas - Visual Studio Code"),
    activity(52, 57, "Chrome", "Docs"),
    activity(57, 97, "Code", "app.ts - Atlas - Visual Studio Code"),
    activity(97, 102, "WeChat"),
    activity(102, 112, "WindowsTerminal"),
    activity(112, 142, "Code", "view.tsx - Atlas - Visual Studio Code"),
    activity(142, 262, "Teams", undefined, "call"),
  ];
  const events = activityEvents(list);
  assert.deepEqual(
    events.map((e) => [e.start / minute, e.end / minute, e.category]),
    [
      [7, 22, "mixed"],
      [22, 142, "development"],
      [142, 262, "call"],
    ],
  );
  assert.deepEqual(
    events.flatMap((e) => e.activityIds),
    list.map((a) => a.id),
  );
  assert.match(events[1].titles[0], /view.tsx/);
});

test("rapid switches already collapsed by the calendar retain their titles and don't split at a quarter hour", () => {
  const blocks = Array.from(
    { length: 120 },
    (_, i) =>
      activity(
        i,
        i + 1,
        i % 2 ? "Code" : "WindowsTerminal",
        i % 2 ? "chart.ts - Atlas - Visual Studio Code" : "npm test",
      ).evidence[0],
  );
  const calendar = activityCalendar(blocks);
  assert.ok(calendar.length > 1);
  const events = activityEvents(calendar);
  assert.equal(events.length, 1);
  assert.equal(events[0].category, "development");
  assert.ok(events[0].titles.includes("npm test"));
  assert.equal(events[0].activityIds.length, calendar.length);
});

test("unrelated quick-switch contexts and long quiet intervals are not continuous work", () => {
  const blocks = Array.from(
    { length: 30 },
    (_, i) =>
      activity(
        i,
        i + 1,
        (i < 15 ? ["Code", "Chrome"] : ["WeChat", "Notion"])[i % 2],
      ).evidence[0],
  );
  const events = activityEvents(activityCalendar(blocks));
  assert.deepEqual(
    events.map((e) => e.category),
    ["mixed", "mixed"],
  );
  const quiet = activityEvents([
    activity(0, 5, "Code"),
    activity(5, 45, "Code", undefined, "quiet"),
    activity(45, 50, "Code"),
  ]);
  assert.deepEqual(
    quiet.map((e) => e.category),
    ["development", "quiet", "development"],
  );
});

test("project switches split sustained work, not file switches or a brief absence of input", () => {
  const list = [
    activity(0, 9, "Code", "a.ts - Atlas - Visual Studio Code"),
    activity(9, 11, "Code", undefined, "quiet"),
    activity(11, 27, "Code", "b.ts - Atlas - Visual Studio Code"),
    activity(27, 50, "Code", "c.ts - Venus - Visual Studio Code"),
  ];
  const events = activityEvents(list);
  assert.deepEqual(
    events.map((e) => e.start / minute),
    [0, 27],
  );
  assert.equal(events[0].category, "development");
});

test("pause, lock, exclusion, idle, unknown data, missing time and session changes cannot be filled in", () => {
  for (const kind of [
    "pause",
    "locked",
    "excluded",
    "idle",
    "unknown",
    "error",
  ] as const) {
    const list = [
      activity(0, 6, "Code"),
      activity(6, 9, "", undefined, kind),
      activity(9, 14, "Code"),
      activity(45, 50, "Code"),
      activity(50, 54, "Code"),
    ];
    list[4].evidence[0].audio!.sessionId = "other";
    const events = activityEvents(list);
    assert.deepEqual(
      events.map((e) => [e.start / minute, e.end / minute]),
      [
        [0, 6],
        [6, 9],
        [9, 14],
        [45, 50],
        [50, 54],
      ],
    );
    assert.equal(events[1].category, kind);
  }
});

test("two consecutive named meetings are distinct and a short meeting cannot rename hours of coding", () => {
  const meeting = (start: number, end: number, title: string): Activity => ({
    ...activity(start, end, "", title, "meeting"),
    evidence: [
      {
        kind: "meeting",
        id: title,
        meetingId: title,
        title,
        detail: "",
        startedAt: new Date(start * minute).toISOString(),
        endedAt: new Date(end * minute).toISOString(),
      },
    ],
  });
  const events = activityEvents([
    meeting(0, 45, "Design"),
    meeting(45, 90, "Hiring"),
  ]);
  assert.deepEqual(
    events.map((e) => e.meetingTitle),
    ["Design", "Hiring"],
  );
  const [withPrelude] = activityEvents([
    activity(0, 10, "Outlook"),
    meeting(10, 130, "Review"),
  ]);
  assert.deepEqual(withPrelude.meetingRange, [10 * minute, 130 * minute]);
  assert.equal(withPrelude.activityIds.length, 2);
  const [combined] = activityEvents([
    activity(0, 60, "Code"),
    meeting(60, 65, "Standup"),
    activity(65, 120, "Code"),
  ]);
  assert.equal(combined.category, "development");
  assert.equal(combined.meetingTitle, undefined);
  assert.equal(combined.activityIds.length, 3);
});

test("overlapping meeting, candidate and call keep all references and count elapsed time once", () => {
  const call = activity(0, 120, "Teams", undefined, "call");
  const meeting: Activity = {
    ...call,
    kind: "meeting",
    id: "meeting",
    title: "版本评审",
    evidence: [
      {
        id: "meeting",
        kind: "meeting",
        meetingId: "m",
        title: "版本评审",
        detail: "",
        startedAt: new Date(0).toISOString(),
        endedAt: new Date(120 * minute).toISOString(),
      },
    ],
  };
  const candidate: Activity = {
    ...meeting,
    kind: "candidate",
    id: "candidate",
    end: 0,
  };
  const events = activityEvents([candidate, meeting, call]);
  assert.equal(events.length, 1);
  assert.equal(events[0].end - events[0].start, 120 * minute);
  assert.equal(events[0].category, "meeting");
  assert.equal(events[0].meetingId, "m");
  assert.equal(events[0].activityIds.length, 3);
});
