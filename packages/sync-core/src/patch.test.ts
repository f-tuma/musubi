import assert from "node:assert/strict";
import type { EventTimeEdit, OccurrenceStart } from "@musubi/types";
import { cancelOccurrencePatch, eventFromCore, eventPatch, taskFromCore, taskPatch, type CoreEvent, type EventEdit, type MusubiEvent, type PatchObject } from "./index";
import { applyPatch } from "./core";
import { google, ical } from "./fixtures";

const at = (value: string): OccurrenceStart => ({ kind: "instant", value });
const zoned = (startLocal: string, endLocal: string, timeZone = "Europe/Prague"): EventTimeEdit => ({ kind: "zoned", timeZone, startLocal, endLocal });
/** The time edit that changes nothing. */
function sameTime({ time }: MusubiEvent): EventTimeEdit | undefined {
  if (!time || time.timeModel.kind === "legacy-unknown") return undefined;
  return time.timeModel.kind === "all-day"
    ? { kind: "all-day", startDate: time.start.toISOString().slice(0, 10), endDate: time.end.toISOString().slice(0, 10) } : time.timeModel;
}
const content = ({ title, description, location, url }: MusubiEvent) => ({ title, description, location, url });

// Saving what is shown, unchanged, writes nothing: the event, its occurrences and tasks.
const events: Record<string, CoreEvent> = Object.fromEntries([
  ...["all_day", "timed", "foreign_zone", "unknown_field", "series_master", "series_exception"].map(name => [`google ${name}`, google.event(name)]),
  ...["all_day", "dst_crossing", "exceptions_only", "floating", "rdate_moved", "rdate_period", "series", "timed", "utc", "zone_custom", "zone_path_prefix"].map(name => [`ical ${name}`, ical.event(name)]),
]);
for (const [name, doc] of Object.entries(events)) {
  const { event, occurrences } = eventFromCore(doc);
  if (event) {
    // Musubi cannot show the dates of a series in a custom zone, so it cannot send them back.
    const patch = event.time ? { ...content(event), recurrence: event.recurrence } : content(event);
    assert.deepEqual(eventPatch(doc, { patch, time: sameTime(event) }), { patch: {}, unmapped: [] }, name);
  }
  for (const occurrence of occurrences)
    assert.deepEqual(eventPatch(doc, { patch: content(occurrence), time: sameTime(occurrence) }, occurrence.originalStart!), { patch: {}, unmapped: [] }, `${name} ${occurrence.originalStart!.value}`);
}
for (const doc of [google.task("due"), google.task("subtask"), ical.task("apple_reminder"), ical.task("child"), ical.task("completed"), ical.task("recurring")]) {
  const { icalUid, sequence, ...task } = taskFromCore(doc).task;
  assert.deepEqual(taskPatch(doc, task), { patch: {}, unmapped: [] }, doc.title);
}

// The event itself.
const timed = ical.event("timed"), allDay = ical.event("all_day"), utc = ical.event("utc"), custom = ical.event("zone_custom");
const one = (name: string, doc: CoreEvent, edit: EventEdit, patch: PatchObject, unmapped: string[] = []) => {
  const result = eventPatch(doc, edit);
  assert.deepEqual(result.patch, patch, name);
  assert.deepEqual(result.unmapped.map(({ field }) => field), unmapped, name);
  return eventFromCore(applyPatch(doc, result.patch)).event!;
};
one("title only", timed, { patch: { title: "Planning" } }, { title: "Planning" });
one("notes removed", timed, { patch: { description: "" } }, { description: null });
one("place renamed", timed, { patch: { location: "Room 5" } }, { "locations/location/name": "Room 5" });
one("place removed", timed, { patch: { location: null } }, { locations: null });
one("place added", utc, { patch: { location: "Room 5" } }, { locations: { location: { name: "Room 5" } } });
const twoPlaces = { ...timed, locations: { a: { name: "Room 4" }, b: { name: "Online" } } };
assert.deepEqual(eventFromCore(twoPlaces).unmapped.map(({ field }) => field), ["locations/b", "participants/blake@example.com/expectReply"]);
one("the place Musubi does not show stays", twoPlaces, { patch: { location: null } }, { "locations/a": null });
one("no member for a colour", timed, { patch: { title: "Planning", color: "red" } }, { title: "Planning" }, ["color"]);

const meeting: CoreEvent = { ...timed, virtualLocations: { 1: { uri: "https://meet.example/a" }, 2: { uri: "https://meet.example/b" } }, links: { 1: { href: "https://example.com/plan" } } };
assert.equal(eventFromCore(meeting).event!.url, "https://meet.example/a");
assert.deepEqual(eventFromCore(meeting).unmapped.map(({ field }) => field), ["virtualLocations/2", "links/1", "participants/blake@example.com/expectReply"]);
assert.equal(eventFromCore({ ...timed, links: meeting.links }).event!.url, "https://example.com/plan");
one("a link sent back as it was is no edit", meeting, { patch: { title: "Planning", url: "https://meet.example/a" } }, { title: "Planning" });
one("a changed online address", meeting, { patch: { url: "https://meet.example/c" } }, { "virtualLocations/1/uri": "https://meet.example/c" });
one("a removed online address leaves the others", meeting, { patch: { url: null } }, { "virtualLocations/1": null });
one("a changed link", { ...timed, links: meeting.links }, { patch: { url: "https://example.com/b" } }, { "links/1/href": "https://example.com/b" });
one("the first link", timed, { patch: { url: "https://example.com" } }, { links: { 1: { href: "https://example.com" } } });

// Time.
one("moved, same length", timed, { time: zoned("2026-11-10T18:00:00.000", "2026-11-10T19:30:00.000") }, { start: "2026-11-10T18:00:00" });
one("longer", timed, { time: zoned("2026-11-10T17:00:00.000", "2026-11-10T19:00:00.000") }, { duration: "PT2H" });
one("another zone, same wall time", timed, { time: zoned("2026-11-10T17:00:00.000", "2026-11-10T18:30:00.000", "America/New_York") }, { timeZone: "America/New_York" });
const night = one("over the clock change, 20:00 to 7:00 is 12 hours", ical.event("dst_crossing"), { time: zoned("2026-10-24T20:00:00.000", "2026-10-25T07:00:00.000") }, { duration: "PT12H" });
assert.equal(night.time!.end.toISOString(), "2026-10-25T06:00:00.000Z");
one("now all day", timed, { time: { kind: "all-day", startDate: "2026-11-10", endDate: "2026-11-11" } }, { start: "2026-11-10T00:00:00", timeZone: null, showWithoutTime: true, duration: "P2D" });
one("one day more", allDay, { time: { kind: "all-day", startDate: "2026-11-20", endDate: "2026-11-22" } }, { duration: "P3D" });
one("now at a time", allDay, { time: zoned("2026-11-20T09:00:00.000", "2026-11-20T10:00:00.000") }, { start: "2026-11-20T09:00:00", timeZone: "Europe/Prague", showWithoutTime: false, duration: "PT1H" });
one("UTC keeps the name the core has for it", utc, { time: zoned("2026-11-12T15:00:00.000", "2026-11-12T15:45:00.000", "UTC") }, { start: "2026-11-12T15:00:00" });
one("a new UTC time", timed, { time: zoned("2026-11-10T17:00:00.000", "2026-11-10T18:30:00.000", "UTC") }, { timeZone: "Etc/UTC" });
one("a title in a custom zone leaves the zone alone", custom, { patch: { title: "Review" } }, { title: "Review" });
one("a time chosen in a known zone replaces a custom one", custom, { time: zoned("2026-11-02T09:00:00.000", "2026-11-02T10:00:00.000") }, { timeZone: "Europe/Prague", timeZones: null });

const overnight: CoreEvent = { ...timed, start: "2026-10-24T23:30:00", duration: "PT4H" }, noLength: CoreEvent = { ...allDay, duration: "P0D" };
assert.equal(eventFromCore(overnight).event!.time!.end.toISOString(), "2026-10-25T01:30:00.000Z");
one("an end in the hour the clocks repeat, sent back", overnight, { time: zoned("2026-10-24T23:30:00.000", "2026-10-25T02:30:00.000") }, {});
one("an all-day event without a length, sent back", noLength, { time: { kind: "all-day", startDate: "2026-11-20", endDate: "2026-11-20" } }, {});
one("a whole day over the clock change", { ...timed, start: "2026-10-24T20:00:00", duration: "P1DT1H" }, { time: zoned("2026-10-24T20:00:00.000", "2026-10-25T21:00:00.000") }, {});
assert.equal(eventFromCore({ ...timed, start: "2026-10-24T20:00:00", duration: "P1DT1H" }).event!.time!.end.toISOString(), "2026-10-25T20:00:00.000Z", "days are nominal, hours exact");

// What an event has besides its text and time.
const bare: CoreEvent = { uid: "bare", start: "2026-11-10T17:00:00", timeZone: "Europe/Prague", duration: "PT1H" };
const { title: noTitle, availability, privacy, reminders } = eventFromCore(bare).event!;
assert.deepEqual({ noTitle, availability, privacy, reminders }, { noTitle: "(untitled)", availability: "busy", privacy: "public", reminders: { useDefault: false, list: [] } });
one("the missing title sent back", bare, { patch: { title: "(untitled)" } }, {});
const full = eventFromCore({
  ...bare, freeBusyStatus: "free", privacy: "private", useDefaultAlerts: true,
  alerts: { 1: { trigger: { "@type": "OffsetTrigger", offset: "-PT10M" } }, 2: { action: "email", trigger: { "@type": "OffsetTrigger", offset: "PT0S", relativeTo: "end" } }, 3: { trigger: { "@type": "AbsoluteTrigger", when: "2026-11-10T08:00:00Z" } } },
  participants: {
    "urn:uuid:room": { name: "Room 4", roles: { attendee: true }, participationStatus: "accepted" }, "/principal/ada": { roles: { owner: true } },
    "attendee-2": { name: "Blake", roles: { attendee: true }, expectReply: true },
  },
});
assert.deepEqual([full.event!.availability, full.event!.privacy], ["free", "private"]);
assert.deepEqual(full.event!.reminders, { useDefault: true, list: [
  { action: "display", relativeTo: "start", offset: "-PT10M" }, { action: "email", relativeTo: "end", offset: "PT0S" }, { action: "display", at: new Date("2026-11-10T08:00:00Z") },
] });
assert.deepEqual(full.event!.attendees.map(({ address, name }) => [address, name]), [["urn:uuid:room", "Room 4"], [null, "Blake"]]);
assert.deepEqual(full.event!.organizer, { address: "/principal/ada", name: null });
assert.deepEqual(full.unmapped.map(({ field }) => field), ["participants/attendee-2/expectReply"]);
const twoRules = eventFromCore({ ...bare, recurrenceRules: ["FREQ=DAILY;COUNT=2", "FREQ=WEEKLY;COUNT=2"] });
assert.equal(twoRules.event!.recurrence, "RRULE:FREQ=DAILY;COUNT=2\nRRULE:FREQ=WEEKLY;COUNT=2");
assert.deepEqual(twoRules.unmapped.map(({ field }) => field), ["recurrenceRules"]);

// A series.
const series = ical.event("series"), text = eventFromCore(series).event!.recurrence!;
assert.equal(text, "RRULE:FREQ=WEEKLY;COUNT=10;BYDAY=MO\nEXDATE;TZID=Europe/Berlin:20261123T090000\nRDATE;TZID=Europe/Berlin:20261125T090000\nEXDATE;TZID=Europe/Berlin:20261130T090000");
one("another rule keeps the exceptions", series, { patch: { recurrence: text.replace("COUNT=10", "COUNT=8") } }, { recurrenceRules: ["FREQ=WEEKLY;COUNT=8;BYDAY=MO"] });
one("one more excluded date", series, { patch: { recurrence: `${text}\nEXDATE:20261109T080000Z` } }, { "recurrenceOverrides/2026-11-09T09:00:00": { excluded: true } });
one("an excluded date back", series, { patch: { recurrence: text.replace(/EXDATE[^\n]*1123T090000\n/, "") } }, { "recurrenceOverrides/2026-11-23T09:00:00": null });
one("no repetition", series, { patch: { recurrence: null } }, { recurrenceRules: null, recurrenceOverrides: null });
one("a repetition", utc, { patch: { recurrence: "FREQ=DAILY;COUNT=3" } }, { recurrenceRules: ["FREQ=DAILY;COUNT=3"] });
one("the end of an all-day series is a date", allDay, { patch: { recurrence: "RRULE:FREQ=DAILY;UNTIL=20261130T000000Z\nEXDATE;VALUE=DATE:20261124" } }, { recurrenceRules: ["FREQ=DAILY;UNTIL=20261130"], recurrenceOverrides: { "2026-11-24T00:00:00": { excluded: true } } });
one("a moved series: the core moves its exceptions", series, { patch: { recurrence: text }, time: zoned("2026-11-02T10:00:00.000", "2026-11-02T10:15:00.000", "Europe/Berlin") }, { start: "2026-11-02T10:00:00" });
one("a line the core cannot hold is reported", utc, { patch: { recurrence: "RRULE:FREQ=DAILY\nRDATE;VALUE=PERIOD:20261120T090000Z/PT3H" } }, { recurrenceRules: ["FREQ=DAILY"] }, ["recurrence"]);

// One occurrence of a series.
const occurrence = (name: string, doc: CoreEvent, start: string, edit: EventEdit, patch: PatchObject) =>
  assert.deepEqual(eventPatch(doc, edit, at(start)), { patch, unmapped: [] }, name);
const usual = "2026-11-09T08:00:00.000Z", moved = "2026-11-16T08:00:00.000Z";
occurrence("an unchanged one gets content of its own", series, usual, { patch: { title: "Standup (long)" }, time: zoned("2026-11-09T09:00:00.000", "2026-11-09T10:00:00.000", "Europe/Berlin") },
  { "recurrenceOverrides/2026-11-09T09:00:00": { title: "Standup (long)", duration: "PT1H" } });
occurrence("a changed one", series, moved, { patch: { title: "Standup (moved again)" } }, { "recurrenceOverrides/2026-11-16T09:00:00/title": "Standup (moved again)" });
occurrence("a changed one, title of the series again", series, moved, { patch: { title: "Standup" } }, { "recurrenceOverrides/2026-11-16T09:00:00/title": null });
occurrence("a cancelled one back", series, "2026-11-30T08:00:00.000Z", { patch: { title: "Standup (back)" } }, { "recurrenceOverrides/2026-11-30T09:00:00": { title: "Standup (back)" } });
occurrence("the first exception of a series", utc, "2026-11-12T14:00:00.000Z", { patch: { title: "Call" } }, { recurrenceOverrides: { "2026-11-12T14:00:00": { title: "Call" } } });
occurrence("a place the occurrence does not have", { ...series, locations: { location: { name: "Room 4" } } }, moved, { patch: { location: null } },
  { "recurrenceOverrides/2026-11-16T09:00:00": { ...series.recurrenceOverrides!["2026-11-16T09:00:00"], locations: null } });
assert.deepEqual(cancelOccurrencePatch(series, at(usual)).patch, { "recurrenceOverrides/2026-11-09T09:00:00": { excluded: true } });
assert.deepEqual(eventPatch(series, { patch: { recurrence: "RRULE:FREQ=DAILY" } }, at(usual)), { patch: {}, unmapped: [{ field: "recurrence", reason: "One occurrence cannot define a series." }] });
for (const time of [zoned("2026-11-09T09:00:00.000", "2026-11-09T09:15:00.000", "America/New_York"), { kind: "all-day", startDate: "2026-11-09", endDate: "2026-11-09" } as const])
  assert.deepEqual(eventPatch(series, { patch: { title: "x" }, time }, at(usual)),
    { patch: { "recurrenceOverrides/2026-11-09T09:00:00": { title: "x" } }, unmapped: [{ field: "time", reason: "One date has the time zone of its series, and is all day only when the series is." }] });
assert.throws(() => eventPatch(series, { patch: { title: "x" } }, { kind: "date", value: "2026-11-09" }), /identified by date/);

// Occurrences without their series: the document is the first of them.
const invitation = ical.event("exceptions_only"), first = "2026-12-03T15:00:00.000Z", second = "2026-12-10T15:00:00.000Z";
occurrence("the document itself", invitation, first, { patch: { title: "Call" } }, { title: "Call" });
occurrence("another date of it", invitation, second, { patch: { title: "Call" } }, { "recurrenceOverrides/2026-12-10T15:00:00/title": "Call" });
occurrence("the other date keeps the place it shared", { ...invitation, locations: { location: { name: "Room 4" } } }, first, { patch: { location: "Room 5" } },
  { "locations/location/name": "Room 5", "recurrenceOverrides/2026-12-10T15:00:00/locations": { location: { name: "Room 4" } } });
occurrence("the other date stays without notes", invitation, first, { patch: { description: "Agenda" } },
  { description: "Agenda", "recurrenceOverrides/2026-12-10T15:00:00": { ...invitation.recurrenceOverrides!["2026-12-10T15:00:00"], description: null } });
assert.deepEqual(eventPatch(invitation, { patch: { title: "Call" }, time: zoned("2026-12-03T16:00:00.000", "2026-12-03T16:30:00.000") }, at(first)),
  { patch: { title: "Call" }, unmapped: [{ field: "time", reason: "The other occurrences of this invitation are identified in the time zone of this one." }] });
assert.deepEqual(cancelOccurrencePatch(invitation, at(first)), { patch: {}, unmapped: [{ field: "status", reason: "This date holds the other occurrences of the invitation." }] });
const { recurrenceOverrides: _others, ...alone } = invitation;
assert.deepEqual(cancelOccurrencePatch(alone, at(first)).patch, { status: "cancelled" });
assert.deepEqual(cancelOccurrencePatch(invitation, at(second)).patch, { "recurrenceOverrides/2026-12-10T15:00:00": null });
occurrence("an occurrence Google keeps on its own", google.event("series_exception"), usual, { patch: { title: "Sync" } }, { title: "Sync" });

// Tasks.
const child = ical.task("child"), done = ical.task("completed"), due = google.task("due"), weekly = ical.task("recurring");
assert.deepEqual(taskPatch(child, { status: "completed", completedAt: new Date("2026-11-12T10:00:00Z"), percentComplete: 100 }).patch, { progress: "completed", progressUpdated: "2026-11-12T10:00:00Z", percentComplete: 100 });
assert.deepEqual(taskPatch(done, { status: "needs-action", completedAt: null, percentComplete: 0 }).patch, { progress: "needs-action", progressUpdated: null, percentComplete: 0 });
assert.deepEqual(taskPatch(due, { status: "completed", completedAt: new Date("2026-11-12T10:00:00Z"), percentComplete: 100 }).patch, { progress: "completed", progressUpdated: "2026-11-12T10:00:00Z" }, "a task that states no percentage");
assert.deepEqual(taskPatch(due, { due: new Date("2026-11-21T00:00:00Z") }).patch, { due: "2026-11-21T00:00:00" });
assert.deepEqual(taskPatch(due, { due: null }).patch, { due: null });
assert.deepEqual(taskPatch(due, { due: new Date("2026-11-20T09:00:00Z"), isAllDay: false }).patch, { due: "2026-11-20T09:00:00", timeZone: "Etc/UTC", showWithoutTime: false });
assert.deepEqual(taskPatch(child, { due: new Date("2026-11-13T17:00:00Z") }).patch, { due: "2026-11-13T18:00:00" }, "a task keeps its zone");
assert.deepEqual(taskPatch(child, { relatedTo: null, priority: 0, url: "https://example.com" }), { patch: { relatedTo: null, priority: 0, links: { 1: { href: "https://example.com" } } }, unmapped: [] });
const linked = { ...child, links: { 1: { href: "https://example.com/a" }, 2: { href: "https://example.com/b" } } };
assert.equal(taskFromCore(linked).task.url, "https://example.com/a");
assert.deepEqual(taskPatch(linked, { url: "https://example.com/c" }).patch, { "links/1/href": "https://example.com/c" });
assert.deepEqual(taskPatch(linked, { url: null }).patch, { "links/1": null });
assert.deepEqual(taskPatch({ ...child, links: { 1: { href: "https://example.com/a" } } }, { url: "" }).patch, { links: null });
assert.deepEqual(taskPatch(weekly, { recurrence: "RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=5" }).patch, { recurrenceRules: ["FREQ=WEEKLY;BYDAY=MO;COUNT=5"] });
assert.deepEqual(taskFromCore({ ...weekly, recurrenceOverrides: { "2026-11-16T08:00:00": { start: "2026-11-17T08:00:00", due: "2026-11-17T20:00:00" } } }).task.recurrence,
  "RRULE:FREQ=WEEKLY;BYDAY=MO\nEXDATE:20261116T080000Z\nRDATE:20261117T080000Z", "a moved date of a task");
assert.deepEqual(taskFromCore({ uid: "bare" }).task.title, "(untitled)");
assert.deepEqual(taskPatch({ uid: "bare" }, { title: "(untitled)" }).patch, {});
assert.deepEqual(taskPatch({ ...due, progress: "failed" }, { status: "needs-action", percentComplete: 40 }).patch, { percentComplete: 40 }, "a status Musubi does not show stays");

// A date of a repeating task that the core holds under the date it came from.
const day16 = "recurrenceOverrides/2026-11-16T08:00:00", day17 = "recurrenceOverrides/2026-11-17T08:00:00";
const time17 = { start: "2026-11-17T08:00:00", due: "2026-11-17T20:00:00" };
const shifted = (own: PatchObject = {}) => ({ ...weekly, recurrenceOverrides: { "2026-11-16T08:00:00": { ...time17, ...own } } });
const dates = (name: string, lines: string[], patch: PatchObject, own?: PatchObject) => {
  const doc = shifted(own), recurrence = ["RRULE:FREQ=WEEKLY;BYDAY=MO", ...lines].join("\n");
  assert.deepEqual(taskPatch(doc, { recurrence }), { patch, unmapped: [] }, name);
  assert.equal(taskFromCore(applyPatch(doc, patch)).task.recurrence, recurrence, `${name}: read again`);
};
dates("sent back", ["EXDATE:20261116T080000Z", "RDATE:20261117T080000Z"], {});
dates("removed", ["EXDATE:20261116T080000Z"], { [day16]: { excluded: true } });
dates("moved on", ["EXDATE:20261116T080000Z", "RDATE:20261118T080000Z"], { [day16]: { excluded: true }, "recurrenceOverrides/2026-11-18T08:00:00": {} });
dates("moved back", [], { [day16]: null });
dates("moved back, with what else it has", [], { [day16]: { progress: "completed" } }, { progress: "completed" });
dates("the usual date besides the new one", ["RDATE:20261117T080000Z"], { [day16]: null, [day17]: {} });
dates("another date beside a changed one", ["EXDATE:20261116T080000Z", "RDATE:20261117T080000Z", "EXDATE:20261123T080000Z"], { "recurrenceOverrides/2026-11-23T08:00:00": { excluded: true } }, { progress: "completed" });
assert.deepEqual(taskPatch({ ...weekly, recurrenceOverrides: { "2026-11-16T08:00:00": { progress: "completed" } } }, { recurrence: "RRULE:FREQ=WEEKLY;BYDAY=MO\nEXDATE:20261123T080000Z" }).patch,
  { "recurrenceOverrides/2026-11-23T08:00:00": { excluded: true } }, "one that is not moved stays");

// Several moved dates: each day a date moved to has lines of its own beside those of the date moved away from it.
const on = (day: number) => ({ start: `2026-11-${day}T08:00:00`, due: `2026-11-${day}T20:00:00` }), slot = (day: number) => `2026-11-${day}T08:00:00`;
const daily = (recurrenceOverrides: Record<string, PatchObject>): typeof weekly => ({ ...weekly, recurrenceRules: ["FREQ=DAILY"], recurrenceOverrides });
const ex = (day: number) => `EXDATE:202611${day}T080000Z`, extra = (day: number) => `RDATE:202611${day}T080000Z`;
const several = (name: string, overrides: Record<string, PatchObject>, change: (lines: string[]) => string[], patch: Record<string, PatchObject | null>) => {
  const doc = daily(overrides), after = change(taskFromCore(doc).task.recurrence!.split("\n"));
  const result = taskPatch(doc, { recurrence: after.join("\n") });
  assert.deepEqual(result, { patch: Object.fromEntries(Object.entries(patch).map(([key, value]) => [`recurrenceOverrides/${key}`, value])), unmapped: [] }, name);
  assert.deepEqual(new Set(taskFromCore(applyPatch(doc, result.patch)).task.recurrence!.split("\n")), new Set(after), `${name}: read again`);
};
const without = (...lines: string[]) => (all: string[]) => all.filter(line => !lines.includes(line)), and = (line: string) => (all: string[]) => [...all, line];
const later = { [slot(16)]: on(17), [slot(17)]: on(18) }, earlier = { [slot(16)]: on(15), [slot(17)]: on(16) };
for (const [name, overrides] of Object.entries({ later, earlier, "onto an excluded day": { [slot(16)]: on(17), [slot(17)]: { excluded: true } } }))
  several(`another date beside dates moved ${name}`, overrides, and(ex(25)), { [slot(25)]: { excluded: true } });
assert.deepEqual(taskFromCore(daily(later)).unmapped.map(({ field }) => field), [`recurrenceOverrides/${slot(16)}`], "a date Musubi does not draw");
several("the last of two moved dates back", later, without(ex(17), extra(18)), { [slot(17)]: null });
several("the first of two moved dates back", later, without(ex(16), extra(17)), { [slot(16)]: null });
several("the first of two moved dates removed", later, without(extra(17)), { [slot(16)]: { excluded: true } });
several("a day another date moved to is not excluded any more", { [slot(16)]: on(17), [slot(17)]: { excluded: true } }, without(ex(17)), { [slot(17)]: null });
assert.deepEqual(taskPatch(daily({ [slot(16)]: on(17), [slot(17)]: { title: "Longer" } }), { recurrence: `RRULE:FREQ=DAILY\n${extra(17)}` }).patch,
  { [day16]: null }, "the day it moved to keeps its own title");
assert.deepEqual(taskPatch(daily({ [slot(16)]: on(17) }), { recurrence: `RRULE:FREQ=DAILY\n${ex(16)}\n${extra(17)}\n${ex(17)}` }).patch,
  { [day16]: { excluded: true }, [day17]: { excluded: true } }, "excluding the day it moved to takes it away");

// A task in a zone Musubi does not know shows no dates, so an empty date is not an edit.
const local = { ...weekly, timeZone: "/custom", timeZones: { "/custom": "XYZ-5" } }, noDates = { start: null, due: null, isAllDay: false };
const inCustomZone = (name: string, edit: Parameters<typeof taskPatch>[1], patch: PatchObject, unmapped: string[]) => {
  const result = taskPatch(local, edit);
  assert.deepEqual([result.patch, result.unmapped.map(({ field }) => field)], [patch, unmapped], name);
};
assert.deepEqual([taskFromCore(local).task.start, taskFromCore(local).task.due], [null, null]);
assert.deepEqual(taskFromCore(local).unmapped.map(({ field }) => field).slice(0, 2), ["timeZone", "recurrenceRules"]);
inCustomZone("sent back", { ...noDates, recurrence: null }, {}, []);
inCustomZone("only the due date", { ...noDates, due: new Date("2026-11-20T10:00:00Z") }, {}, ["due"]);
inCustomZone("only the due date, all day", { ...noDates, isAllDay: true, due: new Date("2026-11-20T00:00:00Z") }, {}, ["due", "isAllDay"]);
inCustomZone("only the repetition", { ...noDates, recurrence: "RRULE:FREQ=DAILY" }, {}, ["recurrence"]);
inCustomZone("both dates", { ...noDates, start: new Date("2026-11-20T09:00:00Z"), due: new Date("2026-11-20T10:00:00Z") },
  { start: "2026-11-20T09:00:00", due: "2026-11-20T10:00:00", timeZone: "Etc/UTC", timeZones: null }, []);
assert.deepEqual(taskFromCore({ ...done, progress: "failed", estimatedDuration: "PT1H" }).unmapped.map(({ field }) => field), ["estimatedDuration", "progress", "progressUpdated"]);

console.log("A patch holds what the person changed and nothing else: OK");
