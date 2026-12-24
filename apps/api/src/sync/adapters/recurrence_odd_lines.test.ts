import assert from "node:assert/strict";
import ICAL from "ical.js";

process.env.DATABASE_URL ??= "postgres://user:pass@localhost:5432/test";
process.env.ENVIRONMENT ??= "test";
process.env.BETTER_AUTH_URL ??= "http://localhost:7531";

// Recurrence lines beyond a plain rule: what other programs read from our
// iCalendar, what an export does with a line no writer can express, and that
// an edit which leaves the rule alone is never refused because of it.
async function main() {
  const { EventSchema, TaskSchema } = await import("@musubi/types");
  const { toVevent, toVtodo, patchEventIcal, patchTaskIcal, projectCaldavTask, vtodoToFields } = await import("./caldav");
  const { diffTaskProjection } = await import("../task_write");
  const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const event = (recurrence: string | null, allDay = false, n = 501) => EventSchema.parse({ id: id(n), creatorID: "owner", organizer: "", revision: 1, title: "Standup", color: "red", calendars: [], isCanceled: false,
    isAllDay: allDay, start: allDay ? "2026-10-19T00:00:00.000Z" : "2026-10-19T07:00:00.000Z", end: allDay ? "2026-10-19T00:00:00.000Z" : "2026-10-19T07:30:00.000Z", recurrence });
  const task = (recurrence: string | null) => TaskSchema.parse({ id: "task", creatorID: "owner", calendarID: "home", title: "Water", due: "2026-10-19T16:00:00Z", recurrence });
  const refused = (error: unknown) => (error as { capability?: string }).capability === "recurrence";
  const exportFile = (events: ReturnType<typeof event>[]) => {
    const calendar = new ICAL.Component("vcalendar"); calendar.updatePropertyWithValue("version", "2.0");
    for (const value of events) calendar.addSubcomponent(toVevent(value, value.id, "keep-as-text"));
    return calendar.toString();
  };
  // ical.js's own expansion of the written file, not Musubi's expander.
  const occurrences = (data: string) => {
    const [vevent] = new ICAL.Component(ICAL.parse(data)).getAllSubcomponents("vevent");
    const iterator = new ICAL.Event(vevent).iterator(), days: string[] = [];
    for (let next = iterator.next(); next && days.length < 20; next = iterator.next()) days.push(next.isDate ? next.toString() : next.toJSDate().toISOString().slice(0, 16));
    return days;
  };

  // Zoned, DATE-TIME, lower-case and bare DATE lines are written as valid
  // iCalendar, at the same moment: another reader excludes and adds the days.
  const zoned = "RRULE:FREQ=DAILY;COUNT=6\nEXDATE;TZID=Europe/Prague:20261020T090000\nEXDATE;VALUE=DATE-TIME:20261021T070000Z\nexdate:20261022T070000Z\nRDATE;TZID=Europe/Prague:20261030T080000";
  for (const data of [toVevent(event(zoned)).toString(), exportFile([event(zoned)])]) {
    assert.deepEqual(occurrences(data.includes("VCALENDAR") ? data : `BEGIN:VCALENDAR\r\nVERSION:2.0\r\n${data}\r\nEND:VCALENDAR`), ["2026-10-19T07:00", "2026-10-23T07:00", "2026-10-24T07:00", "2026-10-30T07:00"]);
    assert.ok(!data.includes("X-MUSUBI-RECURRENCE") && !data.includes("TZID"), data);
  }
  assert.deepEqual(occurrences(exportFile([event("RRULE:FREQ=DAILY;COUNT=4\nEXDATE:20261020", true)])), ["2026-10-19", "2026-10-21", "2026-10-22"]);
  // RFC 5545 3.3.5: a fold takes its first occurrence, a gap the offset before it.
  assert.match(toVevent(event("RRULE:FREQ=DAILY\nEXDATE;TZID=Europe/Prague:20261025T023000")).toString(), /EXDATE:20261025T003000Z/);
  assert.match(toVevent(event("RRULE:FREQ=DAILY\nEXDATE;TZID=Europe/Prague:20260329T023000")).toString(), /EXDATE:20260329T013000Z/);

  // One bad value in a list: an export writes the good ones and keeps the
  // bad one as text; a provider write refuses the line with its reason.
  const mixed = "RRULE:FREQ=DAILY;COUNT=4\nEXDATE:20261020T070000Z,20261099T070000Z";
  const mixedFile = exportFile([event(mixed)]);
  assert.deepEqual(occurrences(mixedFile), ["2026-10-19T07:00", "2026-10-21T07:00", "2026-10-22T07:00"]);
  assert.match(mixedFile, /X-MUSUBI-RECURRENCE:EXDATE:20261099T070000Z/);
  assert.throws(() => toVevent(event(mixed)), refused);

  // A rule with parameters and an RSCALE rule go out exactly as stored.
  const asStored = ["RRULE;X-P=1:FREQ=DAILY;COUNT=4", "RRULE:FREQ=MONTHLY;RSCALE=GREGORIAN;SKIP=FORWARD;BYMONTHDAY=31"];
  for (const stored of asStored) for (const data of [toVevent(event(stored)).toString(), toVtodo(task(stored)).toString(), exportFile([event(stored)])])
    assert.ok(data.includes(stored), `${stored} in ${data}`);
  // EXRULE and X- lines are never sent to a provider; an export writes them as stored.
  for (const stored of ["RRULE:FREQ=DAILY\nX-UNKNOWN:1", "RRULE:FREQ=DAILY;COUNT=4\nEXRULE:FREQ=WEEKLY;COUNT=2"]) {
    assert.throws(() => toVevent(event(stored)), refused, stored);
    assert.throws(() => toVtodo(task(stored)), refused, stored);
    assert.ok(exportFile([event(stored)]).includes(`\r\n${stored.split("\n")[1]}\r\n`), stored);
  }

  // A line no iCalendar writer can express: refused for a provider, text in an export.
  const unwritable = ["INTERVAL=2", "RRULE:FREQ=DAILY\nSUMMARY:not recurrence", "RRULE:FREQ=FOO", "RRULE:FREQ=DAILY\nRDATE;VALUE=PERIOD:20261020T090000Z/PT1H", "RRULE:FREQ=DAILY\nEXDATE;TZID=Mars/Olympus:20261020T090000"];
  for (const stored of unwritable) {
    assert.throws(() => toVevent(event(stored)), refused, stored);
    assert.throws(() => toVtodo(task(stored)), refused, stored);
  }
  // A calendar export with these among normal events writes every event.
  const normal = [null, "RRULE:FREQ=WEEKLY;BYDAY=MO", "RRULE:FREQ=DAILY;COUNT=4;=undefined"];
  const all = [...normal, ...asStored, zoned, mixed, ...unwritable];
  const file = exportFile(all.map((recurrence, index) => event(recurrence, false, 600 + index)));
  const parsed = new ICAL.Component(ICAL.parse(file)).getAllSubcomponents("vevent");
  assert.equal(parsed.length, all.length);
  assert.deepEqual(parsed.slice(-unwritable.length).map(component => component.getFirstPropertyValue("x-musubi-recurrence")),
    ["INTERVAL=2", "SUMMARY:not recurrence", "RRULE:FREQ=FOO", "RDATE;VALUE=PERIOD:20261020T090000Z/PT1H", "EXDATE;TZID=Mars/Olympus:20261020T090000"]);

  // An edit that does not touch the rule keeps the native line and is never
  // refused because of the stored one, for events and tasks, also on the
  // task delivery path (projection, diff, patch).
  const nativeEvent = ["BEGIN:VCALENDAR", "VERSION:2.0", "BEGIN:VEVENT", "UID:native", "DTSTART:20261019T070000Z", "DTEND:20261019T073000Z", "RRULE;X-P=1:FREQ=DAILY;COUNT=4", "EXRULE:FREQ=WEEKLY;COUNT=2", "SUMMARY:Standup", "END:VEVENT", "END:VCALENDAR", ""].join("\r\n");
  const nativeTask = nativeEvent.replace("BEGIN:VEVENT", "BEGIN:VTODO").replace("END:VEVENT", "END:VTODO").replace("DTSTART:20261019T070000Z\r\nDTEND:20261019T073000Z", "DUE:20261019T160000Z");
  const keepsNative = (data: string, stored: string) => assert.ok(data.includes("SUMMARY:Renamed") && data.includes("RRULE;X-P=1:FREQ=DAILY;COUNT=4") && data.includes("EXRULE:FREQ=WEEKLY;COUNT=2"), `${stored}\n${data}`);
  for (const stored of [...asStored, ...unwritable, mixed, zoned, "RRULE:FREQ=DAILY\nX-UNKNOWN:1", "RRULE: FREQ=DAILY;COUNT=4", "RRULE:FREQ=DAILY;COUNT=4;=undefined", "RRULE:FREQ=DAILY\nEXDATE:20260230T000000Z"]) {
    keepsNative(patchEventIcal(nativeEvent, { ...event(stored), title: "Renamed" }, "native", { title: "Renamed" }), stored);
    keepsNative(patchTaskIcal(nativeTask, { ...task(stored), title: "Renamed" }, "native", { title: "Renamed" }), stored);
    const patch = diffTaskProjection(projectCaldavTask(task(stored)), projectCaldavTask({ ...task(stored), title: "Renamed" }));
    assert.deepEqual(Object.keys(patch), ["title"], stored);
    keepsNative(patchTaskIcal(nativeTask, { ...task(stored), title: "Renamed" }, "native", patch), stored);
  }

  // A CalDAV task's `RRULE: FREQ=DAILY` is read with its FREQ.
  const spaced = nativeTask.replace("RRULE;X-P=1:FREQ=DAILY;COUNT=4\r\nEXRULE:FREQ=WEEKLY;COUNT=2", "RRULE: FREQ=DAILY;COUNT=4");
  assert.equal(vtodoToFields(new ICAL.Component(ICAL.parse(spaced)).getFirstSubcomponent("vtodo")!).recurrence, "RRULE:FREQ=DAILY;COUNT=4");

  // A native EXRULE: Musubi does not import it, so the user never saw it and
  // an edit never removes it (the decision table in PR 446), for events and tasks.
  const imported = "RRULE:FREQ=DAILY;COUNT=9", exrule = "EXRULE:FREQ=DAILY;INTERVAL=3;COUNT=3";
  const seriesEvent = nativeEvent.replace("RRULE;X-P=1:FREQ=DAILY;COUNT=4\r\nEXRULE:FREQ=WEEKLY;COUNT=2", `${imported}\r\n${exrule}`);
  const seriesTask = nativeTask.replace("RRULE;X-P=1:FREQ=DAILY;COUNT=4\r\nEXRULE:FREQ=WEEKLY;COUNT=2", `${imported}\r\n${exrule}`);
  const { normalizeCaldavResource } = await import("./caldav_time");
  assert.equal(normalizeCaldavResource({ url: "https://dav.example/cal/series.ics", etag: '"1"', data: seriesEvent })[0]!.recurrence, imported, "EXRULE is not imported");
  assert.equal(vtodoToFields(new ICAL.Component(ICAL.parse(seriesTask)).getFirstSubcomponent("vtodo")!).recurrence, imported);
  const edit = (recurrence: string | null) => [
    () => patchEventIcal(seriesEvent, event(recurrence), "native", { recurrence }),
    () => patchTaskIcal(seriesTask, task(recurrence), "native", { recurrence }),
  ];
  // 1. The rule or its dates change: the EXRULE stays, the change is written.
  for (const recurrence of [`${imported}\nEXDATE:20261020T070000Z`, "RRULE:FREQ=DAILY;COUNT=12"]) for (const run of edit(recurrence)) {
    const data = run();
    assert.ok(data.includes(exrule), data);
    for (const line of recurrence.split("\n")) assert.ok(data.includes(line), `${line} in ${data}`);
  }
  // 2. The repetition is cleared: the EXRULE goes with the rule.
  for (const run of edit(null)) assert.doesNotMatch(run(), /RRULE|EXRULE/);
  // 3. The edit names an EXRULE: refused for a provider, nothing written.
  for (const run of edit(`${imported}\nEXRULE:FREQ=WEEKLY;COUNT=1`)) assert.throws(run, (error: unknown) => refused(error) || (error as { code?: string }).code === "task-recurrence-projection-unsupported");
  // 4. All-day on or off: a COUNT EXRULE still counts the same occurrences and
  // is kept; an UNTIL that would no longer match DTSTART's type is refused.
  assert.ok(patchEventIcal(seriesEvent, event(imported, true), "native", { isAllDay: true, start: event(imported, true).start, end: event(imported, true).end }).includes(exrule));
  assert.ok(patchTaskIcal(seriesTask, { ...task(imported), isAllDay: true }, "native", { isAllDay: true }).includes(exrule));
  const untilRule = "EXRULE:FREQ=DAILY;INTERVAL=3;UNTIL=20261025T070000Z";
  assert.throws(() => patchEventIcal(seriesEvent.replace(exrule, untilRule), event(imported, true), "native", { isAllDay: true, start: event(imported, true).start, end: event(imported, true).end }),
    (error: unknown) => refused(error) && /EXRULE/.test(String((error as Error).message)));
  assert.throws(() => patchTaskIcal(seriesTask.replace(exrule, untilRule), { ...task(imported), isAllDay: true }, "native", { isAllDay: true }), refused);
  // 5. The edit leaves the rule alone: everything native stays.
  for (const data of [patchEventIcal(seriesEvent, { ...event(imported), title: "Renamed" }, "native", { title: "Renamed" }), patchTaskIcal(seriesTask, { ...task(imported), title: "Renamed" }, "native", { title: "Renamed" })])
    assert.ok(data.includes(exrule) && data.includes(imported) && data.includes("SUMMARY:Renamed"), data);
  // An EXRULE that was already broken does not block an edit that leaves it alone.
  const broken = seriesEvent.replace(imported, "SEQUENCE:0").replace(exrule, untilRule.replace("T070000Z", ""));
  assert.match(patchEventIcal(broken, { ...event(null), title: "Renamed" }, "native", { title: "Renamed" }), /SUMMARY:Renamed/);
  // The same table for a series edited with a scope (event time edits on).
  const { prepareCaldavSeriesWrite, prepareCaldavSeriesSplit } = await import("./caldav");
  const { caldavSeriesEvidence } = await import("./caldav_series");
  const ref = { externalEventId: "https://dav.example/cal/series.ics", etag: '"1"', icalUid: "native" };
  const [scopedParsed] = normalizeCaldavResource({ url: ref.externalEventId, etag: ref.etag, data: seriesEvent });
  const master = EventSchema.parse({ ...scopedParsed, id: id(601), revision: 1, creatorID: "owner", organizer: "", color: "red", calendars: ["calendar"], originCalendarID: "calendar" });
  const baseline = { ref, master, children: [] };
  const scoped = (patch: { recurrence?: string | null; title?: string }) => prepareCaldavSeriesWrite(caldavSeriesEvidence(seriesEvent, baseline), baseline, patch).after;
  assert.doesNotMatch(scoped({ recurrence: null }), /RRULE|EXRULE/, "clearing removes the EXRULE with the rule");
  for (const data of [scoped({ recurrence: "RRULE:FREQ=DAILY;COUNT=12" }), scoped({ title: "Renamed" })]) assert.ok(data.includes(exrule), data);
  // One occurrence edited on its own becomes a new exception, written without
  // the master's EXRULE (an exception has no repetition of its own).
  const { planEventScope } = await import("@musubi/calendar");
  const definitionID = id(605), occurrencePatch = { title: "Only this one" };
  const definition = planEventScope(master, [], { operationID: id(606), expectedRevision: 1, scope: "occurrence", expectedOccurrenceRevision: null, originalStart: { kind: "instant", value: "2026-10-20T07:00:00.000Z" }, action: "update", patch: occurrencePatch, ensureDefinition: true }, () => definitionID).creates[0]!;
  const withException = prepareCaldavSeriesWrite(caldavSeriesEvidence(seriesEvent, baseline), baseline, occurrencePatch, definitionID, undefined, definition).after;
  assert.equal(withException.split(exrule).length, 2, withException); assert.match(withException, /SUMMARY:Only this one/);
  // A split would copy an EXRULE that counts from DTSTART into a series that starts later.
  const fifth = { kind: "instant" as const, value: "2026-10-23T07:00:00.000Z" };
  assert.throws(() => prepareCaldavSeriesSplit(caldavSeriesEvidence(seriesEvent, baseline), baseline, { operationID: id(602), scope: "following", action: "update", expectedRevision: 1, originalStart: fifth, expectedOccurrenceRevision: null, patch: { title: "Later" } }),
    (error: unknown) => refused(error) && /EXRULE/.test(String((error as Error).message)));
  const plain = seriesEvent.replace(`\r\n${exrule}`, "");
  assert.match(prepareCaldavSeriesSplit(caldavSeriesEvidence(plain, baseline), baseline, { operationID: id(603), scope: "following", action: "update", expectedRevision: 1, originalStart: fifth, expectedOccurrenceRevision: null, patch: { title: "Later" } }).creation.data, /SUMMARY:Later/);
  // Turning all-day on or off rewrites a task's rule like an event's.
  assert.doesNotMatch(patchTaskIcal(nativeTask.replace("\r\nEXRULE:FREQ=WEEKLY;COUNT=2", ""), { ...task("RRULE:FREQ=DAILY;COUNT=5"), isAllDay: false }, "native", { isAllDay: false }), /X-P=1|COUNT=4/);
  console.log("Odd recurrence lines: zoned dates as valid iCalendar, odd lines as stored, unwritable ones as export text, edits beside them never refused: OK");
}
main().catch(error => { console.error(error); process.exitCode = 1; });
