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
assert.deepEqual(eventFromCore(twoPlaces).unmapped.map(({ field }) => field), ["locations/b"]);
one("the place Musubi does not show stays", twoPlaces, { patch: { location: null } }, { "locations/a": null });
one("no member for a colour, and a link that is only read", timed, { patch: { title: "Planning", color: "red", url: "https://example.com" } }, { title: "Planning" }, ["color", "url"]);

const meeting: CoreEvent = { ...timed, virtualLocations: { 1: { uri: "https://meet.example/a" }, 2: { uri: "https://meet.example/b" } }, links: { 1: { href: "https://example.com/plan" } } };
assert.equal(eventFromCore(meeting).event!.url, "https://meet.example/a");
assert.deepEqual(eventFromCore(meeting).unmapped.map(({ field }) => field), ["virtualLocations/2", "links/1"]);
assert.equal(eventFromCore({ ...timed, links: meeting.links }).event!.url, "https://example.com/plan");
one("a link sent back as it was is no edit", meeting, { patch: { title: "Planning", url: "https://meet.example/a" } }, { title: "Planning" });
one("a removed link is reported", meeting, { patch: { url: null } }, {}, ["url"]);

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
assert.deepEqual(taskFromCore({ ...done, progress: "failed", estimatedDuration: "PT1H" }).unmapped.map(({ field }) => field), ["estimatedDuration", "progress", "progressUpdated"]);

console.log("A patch holds what the person changed and nothing else: OK");
