// The same raw object read by today's adapters and through the canonical form
// must show the same event or task. Every difference is listed here, exactly,
// under its number in the README; a new one or a vanished one fails.
import assert from "node:assert/strict";
import { expandRecurringEvents } from "@musubi/calendar";
import type { EventTimeModel, OccurrenceStart } from "@musubi/types";
import { eventFromCore, taskFromCore, type MusubiEvent, type MusubiEventRead, type MusubiTask } from "./index";
import { google, ical } from "./fixtures";

// Only this test reads today's adapters, and they read their environment on import.
process.env.ENVIRONMENT ??= "test";
process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:1/unused";
process.env.BETTER_AUTH_URL ??= "http://localhost:1";
const adapters = async () => ({
  ...await import("../../../apps/api/src/sync/adapters/google"),
  ...await import("../../../apps/api/src/sync/adapters/caldav_time"),
  ...await import("../../../apps/api/src/sync/adapters/caldav"),
});
let today: Awaited<ReturnType<typeof adapters>>;

type Person = { address: string | null; name: string | null };
type Row = {
  title: string; start: string; end: string; isAllDay: boolean; timeModel: EventTimeModel | null; rule: string[];
  description: string | null; location: string | null; url: string | null; organizer: Person | null;
  attendees: (Person & { role: string; response: string | null })[]; status: string; isCanceled: boolean;
};
/** One event or series: its rows by original start, and what a calendar draws of it. */
type View = { rows: Record<string, Row>; drawn: string[] | string };
type Drawable = { row: Row; originalStart: OccurrenceStart | null; start: Date; end: Date; recurrence: string | null };

const SERIES = "00000000-0000-4000-8000-000000000001";
const rules = (text: string | null) => (text ?? "").split("\n").filter(line => /^(RRULE|EXRULE)/.test(line));
const byAddress = <T extends Person>(people: T[]) => [...people].sort((a, b) => (a.address ?? "").localeCompare(b.address ?? ""));

function view(items: Drawable[]): View {
  const rows = Object.fromEntries(items.map(item => [item.originalStart?.value ?? "event", item.row]));
  const events = items.map((item, index) => ({
    id: item.originalStart ? `00000000-0000-4000-8000-${String(index + 2).padStart(12, "0")}` : SERIES, seriesID: item.originalStart ? SERIES : null, originalStart: item.originalStart,
    title: item.row.title, start: item.start, end: item.end, isAllDay: item.row.isAllDay, isCanceled: item.row.isCanceled,
    timeModel: item.row.timeModel ?? { kind: "legacy-unknown" as const }, recurrence: item.recurrence,
  }));
  try {
    const drawn = expandRecurringEvents(events, new Date("2026-10-01"), new Date("2027-01-31"), { consumerTimeZone: "Europe/Prague", strict: true });
    return { rows, drawn: drawn.map(event => `${event.start.toISOString()} ${event.end.toISOString()} ${event.title}`).sort() };
  } catch (error) { return { rows, drawn: `fails: ${(error as Error).message}` }; }
}

// ---- Today -------------------------------------------------------------

type Today = ReturnType<typeof today.normalizeCaldavResource>[number];
/** The provider's words in the words of the core. */
const WORDS: Record<string, string> = {
  required: "attendee", "REQ-PARTICIPANT": "attendee", "OPT-PARTICIPANT": "optional", "NON-PARTICIPANT": "informational", CHAIR: "chair",
  needsAction: "needs-action",
};
const word = (value: string | null | undefined, missing: string) => !value ? missing : WORDS[value] ?? value.toLowerCase();
const plain = <T extends Person>({ address, name }: T): Person => ({ address: address?.replace(/^mailto:/i, "") ?? null, name });
function fromToday(events: Today[]): View {
  return view(events.map(event => ({
    row: {
      title: event.title, start: event.start.toISOString(), end: event.end.toISOString(), isAllDay: event.isAllDay, timeModel: event.timeModel ?? null,
      rule: rules(event.recurrence), description: event.description ?? null, location: event.location ?? null, url: event.url ?? null,
      organizer: event.providerState?.organizer ? plain(event.providerState.organizer) : null,
      attendees: byAddress((event.providerState?.attendees ?? []).map(person => ({ ...plain(person), role: word(person.role, "attendee"), response: word(person.response, "needs-action") }))),
      status: event.isCanceled ? "cancelled" : word(event.providerState?.status, "confirmed"), isCanceled: !!event.isCanceled,
    },
    originalStart: event.originalStart ?? null, start: event.start, end: event.end, recurrence: event.recurrence ?? null,
  })));
}
async function googleToday(names: string[]): Promise<View> {
  const items = names.map(name => google.item("events", name));
  const { changes } = await today.fetchGoogleChanges("token", "calendar", null, { timeModels: true, fetchImpl: (async () => Response.json({ items, nextSyncToken: "next" })) as typeof fetch });
  return fromToday(changes.map(change => { assert.equal(change.kind, "event"); return change.data as Today; }));
}
const icalToday = (body: string) => fromToday(today.normalizeCaldavResource({ url: "https://dav.example/x.ics", data: body }));

// ---- Through the core --------------------------------------------------

function fromCore(...reads: MusubiEventRead[]): View {
  return view(reads.flatMap(read => [...(read.event ? [read.event] : []), ...read.occurrences]).map((event: MusubiEvent) => ({
    row: {
      title: event.title, start: event.time?.start.toISOString() ?? "none", end: event.time?.end.toISOString() ?? "none",
      isAllDay: event.time?.isAllDay ?? false, timeModel: event.time?.timeModel ?? null, rule: rules(event.recurrence),
      description: event.description, location: event.location, url: event.url, organizer: event.organizer, attendees: byAddress(event.attendees),
      status: event.status, isCanceled: event.isCanceled,
    },
    originalStart: event.originalStart, start: event.time?.start ?? new Date(NaN), end: event.time?.end ?? new Date(NaN), recurrence: event.recurrence,
  })));
}

/** Paths at which the two views differ, with both values. */
function differences(today: unknown, core: unknown, path = ""): Record<string, [unknown, unknown]> {
  const object = (value: unknown) => !!value && typeof value === "object" && !Array.isArray(value);
  if (object(today) && object(core)) {
    const [a, b] = [today, core] as Record<string, unknown>[];
    return Object.assign({}, ...[...new Set([...Object.keys(a!), ...Object.keys(b!)])].map(key => differences(a![key], b![key], path ? `${path} ${key}` : key)));
  }
  try { assert.deepEqual(today, core); return {}; } catch { return { [path]: [today, core] }; }
}
const texts = (rows: Record<string, [unknown, unknown]>) => Object.fromEntries(Object.entries(rows).map(([path, [now, core]]) => [path, now === undefined ? "only in the core" : core === undefined ? "only today" : String(now).startsWith("fails") ? `today ${now}` : `${now} | ${core}`]));

type Case = {
  /** Difference number in the README, when there is one. */
  number?: number;
  /** Why today's adapter refuses the raw object as it is. */
  refused?: RegExp;
  /** The zone name today's adapter accepts for the one in the file, so that the rest is compared. */
  zone?: [string, string];
  different?: Record<string, string>;
  unmapped?: string[];
  /** What the calendar draws, stated here where today has nothing to compare with. */
  drawn?: string[];
};
const ZONE = /Unsupported time zone/;
const GOOGLE: Record<string, Case> = {
  all_day: {}, timed: {}, unknown_field: {},
  foreign_zone: { number: 1, refused: /endpoint zones/, drawn: ["2026-11-20T14:00:00.000Z 2026-11-20T20:30:00.000Z Flight JFK → LAX"] },
};
/** Weekly on Monday; 2 November and 28 December excluded, 16 November cancelled, 4 November added, 9 November moved. */
const GOOGLE_SERIES: Case = {
  number: 2, different: { drawn: "today fails: Cannot expand event: recurrence-value-kind-mismatch" },
  drawn: [
    ...["2026-10-05T07", "2026-10-12T07", "2026-10-19T07", "2026-10-26T08", "2026-11-04T08"].map(hour => `${hour}:00:00.000Z ${hour}:30:00.000Z Weekly sync`),
    "2026-11-09T13:00:00.000Z 2026-11-09T13:45:00.000Z Weekly sync (moved)",
    ...["2026-11-23T08", "2026-11-30T08", "2026-12-07T08", "2026-12-14T08", "2026-12-21T08"].map(hour => `${hour}:00:00.000Z ${hour}:30:00.000Z Weekly sync`),
  ],
};
const ICAL: Record<string, Case> = {
  all_day: {}, dst_crossing: {}, floating: {}, utc: {},
  timed: { unmapped: ["participants/blake@example.com/expectReply"] },
  exceptions_only: { number: 3, refused: /masterless overrides/, drawn: ["2026-12-03T15:00:00.000Z 2026-12-03T15:30:00.000Z Sync", "2026-12-10T16:00:00.000Z 2026-12-10T16:30:00.000Z Sync (later)"] },
  rdate_moved: { number: 4, different: { "rows 2026-11-16T09:00:00.000Z": "only today" } },
  rdate_period: {
    number: 5,
    different: { "rows 2026-11-20T08:00:00.000Z": "only in the core", "rows 2026-11-21T08:00:00.000Z": "only in the core", drawn: "today fails: Cannot expand event: unsupported-recurrence-value" },
    drawn: [
      "2026-11-02T08:00:00.000Z 2026-11-02T09:00:00.000Z Workshop", "2026-11-09T08:00:00.000Z 2026-11-09T09:00:00.000Z Workshop",
      "2026-11-20T08:00:00.000Z 2026-11-20T11:00:00.000Z Workshop", "2026-11-21T08:00:00.000Z 2026-11-21T10:30:00.000Z Workshop",
      "2026-11-22T08:00:00.000Z 2026-11-22T09:00:00.000Z Workshop",
    ],
  },
  series: { number: 6, refused: ZONE, zone: ["W. Europe Standard Time", "Europe/Berlin"], different: { "rows 2026-11-30T08:00:00.000Z": "only today" } },
  zone_path_prefix: { number: 6, refused: ZONE, zone: ["/mozilla.org/20050126_1/Europe/Paris", "Europe/Paris"] },
  zone_x_lic: { number: 6, refused: ZONE, zone: ["Central European", "Europe/Vienna"] },
  zone_custom: { number: 7, refused: ZONE, unmapped: ["timeZone", "recurrenceRules"] },
  zone_fixed_offset: { number: 7, refused: ZONE, unmapped: ["timeZone", "recurrenceRules"] },
  zone_unconvertible: { number: 7, refused: ZONE, unmapped: ["timeZone"] },
};

async function check(name: string, expected: Case, now: () => View | Promise<View>, renamed: (() => View) | undefined, reads: MusubiEventRead[]) {
  const core = fromCore(...reads);
  assert.deepEqual(reads.flatMap(read => read.unmapped.map(({ field }) => field)), expected.unmapped ?? [], `${name}: reported fields`);
  if (expected.refused) await assert.rejects(async () => now(), expected.refused, `${name}: today`);
  if (expected.drawn) assert.deepEqual(core.drawn, expected.drawn, `${name}: drawn`);
  const read = expected.refused ? renamed : now;
  if (read) assert.deepEqual(texts(differences(await read(), core)), expected.different ?? {}, `${name}: differences`);
  if (!expected.unmapped) assert.ok(Array.isArray(core.drawn) && core.drawn.length, `${name}: ${core.drawn}`);
}

type TaskCase = Pick<Case, "number" | "different" | "unmapped">;
const TASKS: Record<string, TaskCase> = {
  "google due": {}, "google unknown_field": {},
  // The copied canonical forms are older than the member `links`.
  "google subtask": { different: { url: "https://mail.google.com/mail/#all/abc | null" } },
  "ical completed": {},
  "ical apple_reminder": { unmapped: ["alerts"] }, "ical child": { unmapped: ["alerts", "keywords", "timeZone"] },
  "ical recurring": {
    number: 8, unmapped: ["progress", "progressUpdated"].map(member => `recurrenceOverrides/2026-11-16T08:00:00/${member}`),
    different: { recurrence: "RRULE:FREQ=WEEKLY;BYDAY=MO\nEXDATE:20261116T080000Z\nRDATE:20261116T080000Z | RRULE:FREQ=WEEKLY;BYDAY=MO" },
  },
};
const TASK_FIELDS = ["title", "description", "status", "start", "due", "isAllDay", "completedAt", "percentComplete", "priority", "recurrence", "relatedTo", "url", "sequence"] as const;
type ShownTask = Pick<MusubiTask, typeof TASK_FIELDS[number]>;
const shown = (task: ShownTask) => Object.fromEntries(TASK_FIELDS.map(field => {
  const value = task[field];
  return [field, value instanceof Date ? value.toISOString() : value];
}));
function checkTask(name: string, expected: TaskCase) {
  const [provider, file] = name.split(" ") as ["google" | "ical", string];
  const now = provider === "google" ? today.toNormalizedGoogleTask(google.item("tasks", file)) : today.icalToNormalizedTask({ url: "https://dav.example/x.ics", data: ical.body("tasks", file) });
  const read = taskFromCore(provider === "google" ? google.task(file) : ical.task(file));
  assert.deepEqual(read.unmapped.map(({ field }) => field), expected.unmapped ?? [], `${name}: reported fields`);
  assert.deepEqual(texts(differences(shown(now as ShownTask), shown(read.task))), expected.different ?? {}, `${name}: differences`);
}

async function main() {
  today = await adapters();
  for (const [name, expected] of Object.entries(GOOGLE))
    await check(`google ${name}`, expected, () => googleToday([name]), undefined, [eventFromCore(google.event(name))]);
  const master = google.event("series_master");
  await check("google series", GOOGLE_SERIES, () => googleToday(["series_master", "series_exception", "cancelled_occurrence"]), undefined,
    [eventFromCore(master), eventFromCore(google.event("series_exception"), master), eventFromCore(google.event("cancelled_occurrence"), master)]);
  for (const [name, expected] of Object.entries(ICAL)) {
    const body = ical.body("events", name), { zone } = expected;
    await check(`ical ${name}`, expected, () => icalToday(body), zone && (() => icalToday(body.replaceAll(zone[0], zone[1]))), [eventFromCore(ical.event(name))]);
  }
  // Difference 9: neither side reads it, so there is no canonical form to compare.
  assert.throws(() => icalToday(ical.body("events", "this_and_future")), /RANGE overrides/);
  for (const [name, expected] of Object.entries(TASKS)) checkTask(name, expected);
  console.log("The core and today's adapters show the same events and tasks, except for the listed differences: OK");
}
main().catch(error => { console.error(error); process.exitCode = 1; });
