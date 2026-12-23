import assert from "node:assert/strict";
import { EventSchema, type Event, type EventTimeEdit } from "@musubi/types";
import { expandRecurringEvents } from "./recurrence";
import { resolveEventTimeEdit } from "./time-edit";
import { planEventScope, type EventScopePlan } from "./scope-plan";
import { recurrenceUntilEndDate } from "./finite-series";
import { seriesEditWrites } from "./recurrence-edit";
import { editEventTimeDraft, knownEventTimeDraft } from "./time-draft";

// Monday 19 October 2026 in Prague; the clocks go back on the 25th, so a
// 9:00 occurrence is 7:00 UTC before and 8:00 UTC after.
const operationID = "00000000-0000-4000-8000-000000000020";
const newID = () => "00000000-0000-4000-8000-000000000002";
const halfHourLater = (local: string) => new Date(Date.parse(`${local}Z`) + 30 * 60_000).toISOString().slice(0, 19);
const zoned = (startLocal: string, timeZone = "Europe/Prague"): EventTimeEdit => ({ kind: "zoned", timeZone, startLocal, endLocal: halfHourLater(startLocal) });
const floating = (startLocal: string): EventTimeEdit => ({ kind: "floating", startLocal, endLocal: halfHourLater(startLocal) });
const allDay = (startDate: string): EventTimeEdit => {
  const end = new Date(`${startDate}T00:00:00Z`); end.setUTCDate(end.getUTCDate() + 1);
  return { kind: "all-day", startDate, endDate: end.toISOString().slice(0, 10) };
};
const series = (rule: string, time: EventTimeEdit = zoned("2026-10-19T09:00:00")): Event => EventSchema.parse({
  id: "00000000-0000-4000-8000-000000000001", revision: 4, creatorID: "owner", organizer: "", title: "Standup", color: "#7A8BA3",
  calendars: ["00000000-0000-4000-8000-000000000010"], isCanceled: false, recurrence: `RRULE:${rule}`, ...resolveEventTimeEdit(time) });
const apply = (master: Event, plan: EventScopePlan) => {
  const result = new Map([[master.id, master]]);
  for (const event of [...plan.updates, ...plan.creates]) result.set(event.id, event);
  return [...result.values()];
};
const occurrences = (events: Event[]) => expandRecurringEvents(events, new Date("2026-01-01T00:00Z"), new Date("2028-01-01T00:00Z"), { consumerTimeZone: "UTC" })
  .map(event => event.start.toISOString());
const moveSeries = (master: Event, time: EventTimeEdit, patch = {}) =>
  planEventScope(master, [], { operationID, expectedRevision: 4, scope: "series", action: "update", patch, time }, newID);
/** The rule of the series after its time moved. */
const ruleAfter = (rule: string, time: EventTimeEdit, from?: EventTimeEdit) =>
  moveSeries(series(rule, from), time).updates[0]!.recurrence!.replace(/^RRULE:/, "");

// The reported fault: a later time of day dropped the last occurrence.
{
  const master = series("FREQ=DAILY;UNTIL=20261030T080000Z");
  const plan = moveSeries(master, zoned("2026-10-19T10:00:00"));
  assert.equal(plan.updates[0]!.recurrence, "RRULE:FREQ=DAILY;UNTIL=20261030T090000Z");
  const after = occurrences(apply(master, plan));
  assert.equal(after.length, occurrences([master]).length);
  assert.equal(after.at(-1), "2026-10-30T09:00:00.000Z");
  // Outlook's end date comes from the planned rule, so it keeps the 30th too.
  assert.equal(recurrenceUntilEndDate(plan.updates[0]!, "20261030T090000Z"), "2026-10-30");
}

// A whole-series time edit planned on a client moves the end the same way.
{
  const master = series("FREQ=DAILY;UNTIL=20261030T080000Z");
  const occurrence = expandRecurringEvents([master], new Date("2026-10-21T00:00Z"), new Date("2026-10-22T00:00Z"), { consumerTimeZone: "UTC" })[0]!;
  const draft = knownEventTimeDraft(occurrence)!;
  const edited = editEventTimeDraft(occurrence, occurrence, { ...draft, startTime: "10:00", endTime: "10:30" });
  const [update] = seriesEditWrites({ master, occurrence, edited, scope: "series" }).updates;
  assert.equal(update!.recurrence, "RRULE:FREQ=DAILY;UNTIL=20261030T090000Z");
  assert.equal(update!.contentPatch?.recurrence, "RRULE:FREQ=DAILY;UNTIL=20261030T090000Z");
}

// The last moment moves on the clock, also across the DST change and zones.
for (const [time, until] of [
  [zoned("2026-10-22T10:00:00"), "20261030T090000Z"],
  // From 9:00 to 1:00 the next day: the end lets the same date in.
  [zoned("2026-10-20T01:00:00"), "20261030T080000Z"],
  // The same wall time in New York, which changes its clocks a week later.
  [zoned("2026-10-19T09:00:00", "America/New_York"), "20261030T130000Z"],
  [floating("2026-10-19T09:00:00"), "20261030T090000"],
] as const) assert.equal(ruleAfter("FREQ=DAILY;UNTIL=20261030T080000Z", time), `FREQ=DAILY;UNTIL=${until}`, JSON.stringify(time));

// A move over midnight takes the last date with it.
assert.equal(ruleAfter("FREQ=DAILY;UNTIL=20261030T223000Z", zoned("2026-10-20T00:30:00"), zoned("2026-10-19T23:30:00")), "FREQ=DAILY;UNTIL=20261030T233000Z");
{
  const master = series("FREQ=DAILY;UNTIL=20261030T223000Z", zoned("2026-10-19T23:30:00"));
  const plan = moveSeries(master, zoned("2026-10-20T00:30:00"));
  assert.equal(occurrences(apply(master, plan)).at(-1), "2026-10-30T23:30:00.000Z");
}

// An end that still ends the same occurrence stays as the person set it.
for (const time of [zoned("2026-10-19T10:00:00"), zoned("2026-10-20T09:00:00")])
  assert.equal(ruleAfter("FREQ=DAILY;UNTIL=20261030T225959Z", time), "FREQ=DAILY;UNTIL=20261030T225959Z");
assert.equal(ruleAfter("FREQ=DAILY;UNTIL=20261029T233000Z", zoned("2026-10-18T23:30:00"), zoned("2026-10-19T00:30:00")), "FREQ=DAILY;UNTIL=20261029T233000Z");

// The end takes the form of the series: a date, UTC or a wall time.
assert.equal(ruleAfter("FREQ=DAILY;UNTIL=20261030", allDay("2026-10-20"), allDay("2026-10-19")), "FREQ=DAILY;UNTIL=20261030");
assert.equal(ruleAfter("FREQ=WEEKLY;UNTIL=20261109", allDay("2026-10-20"), allDay("2026-10-19")), "FREQ=WEEKLY;UNTIL=20261110");
assert.equal(ruleAfter("FREQ=DAILY;UNTIL=20261030", zoned("2026-10-19T09:00:00"), allDay("2026-10-19")), "FREQ=DAILY;UNTIL=20261030T080000Z");
assert.equal(ruleAfter("FREQ=DAILY;UNTIL=20261030T080000Z", allDay("2026-10-19")), "FREQ=DAILY;UNTIL=20261030");
assert.equal(ruleAfter("FREQ=DAILY;UNTIL=20261030T090000", floating("2026-10-19T10:00:00"), floating("2026-10-19T09:00:00")), "FREQ=DAILY;UNTIL=20261030T100000");

// Where the remaining occurrences stay on their dates the end stays: the
// series gets shorter, and no occurrence is added after its end.
for (const [rule, start] of [
  ["FREQ=WEEKLY;UNTIL=20261109T080000Z;BYDAY=MO", "10-26T09"],
  ["FREQ=WEEKLY;UNTIL=20261109T080000Z", "10-26T09"],
  ["FREQ=WEEKLY;UNTIL=20261109T080000Z;BYDAY=MO", "10-12T09"],
  ["FREQ=WEEKLY;UNTIL=20261030T080000Z;BYDAY=MO,TU,WE,TH,FR", "10-20T09"],
  ["FREQ=DAILY;UNTIL=20261030T080000Z", "10-22T09"],
  ["FREQ=DAILY;UNTIL=20261030T140000Z;BYHOUR=9,15", "10-20T09"],
] as const) {
  assert.equal(ruleAfter(rule, zoned(`2026-${start}:00:00`)), rule, `${rule} from ${start}`);
  const master = series(rule), plan = moveSeries(master, zoned(`2026-${start}:00:00`));
  assert.equal(occurrences(apply(master, plan)).at(-1)! <= occurrences([master]).at(-1)!, true, `${rule} from ${start}`);
}
assert.equal(ruleAfter("FREQ=WEEKLY;UNTIL=20261109T080000Z;BYDAY=MO", zoned("2026-10-26T10:00:00")), "FREQ=WEEKLY;UNTIL=20261109T090000Z;BYDAY=MO");
assert.equal(ruleAfter("FREQ=MONTHLY;UNTIL=20270315T080000Z;BYMONTHDAY=15", zoned("2026-11-15T09:00:00"), zoned("2026-10-15T09:00:00")), "FREQ=MONTHLY;UNTIL=20270315T080000Z;BYMONTHDAY=15");

// Where the occurrences go to other dates the end goes with them: none is lost.
for (const [from, to, was, now] of [
  // Mondays become Tuesdays.
  ["10-19T09", "10-20T09", "FREQ=WEEKLY;UNTIL=20261109T080000Z", "FREQ=WEEKLY;UNTIL=20261110T080000Z"],
  // The other weeks.
  ["10-19T09", "10-26T09", "FREQ=WEEKLY;INTERVAL=2;UNTIL=20261116T080000Z;BYDAY=MO", "FREQ=WEEKLY;INTERVAL=2;UNTIL=20261123T080000Z;BYDAY=MO"],
  // Several a day, on Tuesdays instead of Mondays.
  ["10-19T09", "10-20T09", "FREQ=WEEKLY;UNTIL=20261109T140000Z;BYHOUR=9,15", "FREQ=WEEKLY;UNTIL=20261110T140000Z;BYHOUR=9,15"],
  // The 15th of every other month, five of them.
  ["10-15T09", "11-15T09", "FREQ=MONTHLY;INTERVAL=2;UNTIL=20270615T070000Z;BYMONTHDAY=15", "FREQ=MONTHLY;INTERVAL=2;UNTIL=20270715T070000Z;BYMONTHDAY=15"],
] as const) {
  const master = series(was, zoned(`2026-${from}:00:00`)), plan = moveSeries(master, zoned(`2026-${to}:00:00`));
  assert.equal(plan.updates[0]!.recurrence, `RRULE:${now}`, `${was} to ${to}`);
  assert.equal(occurrences(apply(master, plan)).length, occurrences([master]).length, `${was} to ${to}`);
}

// An end no calendar reaches stays; one that is only far moves like any other.
// Neither is expanded to: a plan of such a series stays fast. 22:59:59 on
// 31 December 9999 is the last wall time Prague reaches in a calendar.
{
  const started = performance.now();
  for (const freq of ["DAILY", "WEEKLY", "MONTHLY", "WEEKLY;INTERVAL=2"])
    for (const end of ["99991231T000000Z", "99991231T215959Z"])
      for (const start of ["2026-10-19T10:00:00", "2026-10-20T09:00:00"]) {
        // Weeks and months a day later take the last date allowed, 30 December
        // at 9:00, to the 31st; a daily series stays on its dates.
        const along = start === "2026-10-20T09:00:00" && freq !== "DAILY" && end === "99991231T000000Z";
        assert.equal(ruleAfter(`FREQ=${freq};UNTIL=${end}`, zoned(start)), `FREQ=${freq};UNTIL=${along ? "99991231T080000Z" : end}`, `${freq} ${end} ${start}`);
      }
  for (const [was, now] of [
    ["DAILY;UNTIL=99980101T080000Z", "DAILY;UNTIL=99980101T090000Z"],
    ["DAILY;UNTIL=29991231T080000Z", "DAILY;UNTIL=29991231T090000Z"],
    ["WEEKLY;UNTIL=29991230T080000Z", "WEEKLY;UNTIL=29991230T090000Z"],
  ] as const) assert.equal(ruleAfter(`FREQ=${was}`, zoned("2026-10-19T10:00:00")), `FREQ=${now}`);
  assert.equal(ruleAfter("FREQ=DAILY;UNTIL=99991231T215959Z", allDay("2026-10-19")), "FREQ=DAILY;UNTIL=99991231");
  assert.equal(ruleAfter("FREQ=DAILY;UNTIL=20991231T140000Z;BYHOUR=9,15", zoned("2026-10-20T09:00:00")), "FREQ=DAILY;UNTIL=20991231T140000Z;BYHOUR=9,15");
  assert.ok(performance.now() - started < 10_000, "far ends are not expanded to");
}

// A rule the person changed with the move is what they wrote; one sent back
// unchanged is no change of the rule.
{
  const master = series("FREQ=DAILY;UNTIL=20261030T080000Z");
  assert.equal(moveSeries(master, zoned("2026-10-19T10:00:00"), { recurrence: "RRULE:FREQ=DAILY;UNTIL=20261028T080000Z" }).updates[0]!.recurrence,
    "RRULE:FREQ=DAILY;UNTIL=20261028T080000Z");
  assert.equal(moveSeries(master, zoned("2026-10-19T10:00:00"), { recurrence: master.recurrence }).updates[0]!.recurrence,
    "RRULE:FREQ=DAILY;UNTIL=20261030T090000Z");
}

// This and following: the new series keeps every remaining occurrence.
{
  const master = series("FREQ=DAILY;UNTIL=20261030T080000Z");
  const plan = planEventScope(master, [], { operationID, expectedRevision: 4, scope: "following", action: "update", patch: {},
    originalStart: { kind: "instant", value: "2026-10-26T08:00:00.000Z" }, expectedOccurrenceRevision: null, time: zoned("2026-10-26T10:00:00") }, newID);
  assert.equal(plan.updates[0]!.recurrence, "RRULE:FREQ=DAILY;COUNT=7");
  assert.equal(plan.creates[0]!.recurrence, "RRULE:FREQ=DAILY;UNTIL=20261030T090000Z");
  const after = occurrences(apply(master, plan));
  assert.equal(after.length, occurrences([master]).length);
  assert.equal(after.at(-1), "2026-10-30T09:00:00.000Z");
}

console.log("Scope plans: the end of a moved series follows its dates: OK");
