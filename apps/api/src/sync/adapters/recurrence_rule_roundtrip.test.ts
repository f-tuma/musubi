import assert from "node:assert/strict";
import ICAL from "ical.js";

process.env.DATABASE_URL ??= "postgres://user:pass@localhost:5432/test";
process.env.ENVIRONMENT ??= "test";
process.env.BETTER_AUTH_URL ??= "http://localhost:7531";

// Real rules as Apple, Google and Outlook write them, and odd ones, through
// import, edit and export: the rule keeps its meaning or the write is refused
// with its reason; no line is dropped.
async function main() {
  const { EventSchema, TaskSchema } = await import("@musubi/types");
  const { toVevent, toVtodo, patchEventIcal, patchTaskIcal } = await import("./caldav");
  const { normalizeCaldavResource } = await import("./caldav_time");
  const { encodeEventV1, encodeTaskV1 } = await import("@musubi/sync-codec");
  const meaning = (rule: string) => {
    const recur = ICAL.Recur.fromString(rule.replace(/^RRULE:/i, "").replace(/(^|;)=undefined(?=;|$)/g, "$1").toUpperCase()).toJSON() as Record<string, unknown>;
    return JSON.stringify(Object.fromEntries(Object.entries(recur).filter(([key, value]) => value !== undefined && !(key === "interval" && value === 1) && key !== "wkst").sort()));
  };
  const nativeRules = (data: string, kind: "vevent" | "vtodo") => { const root = new ICAL.Component(ICAL.parse(data)); return (root.name === kind ? [root] : root.getAllSubcomponents(kind)).flatMap(component => component.getAllProperties("rrule").map(property => "RRULE:" + (property.getFirstValue() as ICAL.Recur).toString())); };
  const googleRules = (plan: ReturnType<typeof encodeEventV1>) => {
    const data = plan.nativePlan.data;
    assert.ok(data.planKind === "json-body" && data.body);
    return (data.body as unknown as { recurrence: string[] }).recurrence;
  };
  const context = { action: "create" as const, operationId: "00000000-0000-4000-8000-000000000071", acceptedAt: "2026-10-12T07:08:09.123Z" };
  const event = (recurrence: string) => EventSchema.parse({ id: "00000000-0000-4000-8000-000000000501", creatorID: "owner", organizer: "", revision: 1, title: "Standup", color: "red", calendars: [], isCanceled: false,
    isAllDay: false, start: "2026-10-19T07:00:00.000Z", end: "2026-10-19T07:30:00.000Z", recurrence });
  const task = (recurrence: string) => TaskSchema.parse({ id: "task", creatorID: "owner", calendarID: "home", title: "Water", due: "2026-10-19T16:00:00Z", recurrence });

  const native = [
    ["Apple", "RRULE:FREQ=WEEKLY;INTERVAL=1;UNTIL=20261130T225959Z;BYDAY=MO"],
    ["Apple", "RRULE:FREQ=MONTHLY;INTERVAL=1;BYMONTHDAY=19"],
    ["Google", "RRULE:FREQ=WEEKLY;WKST=MO;UNTIL=20261130T225959Z;BYDAY=MO"],
    ["Google", "RRULE:FREQ=DAILY;COUNT=4"],
    ["Outlook", "RRULE:FREQ=WEEKLY;UNTIL=20261130T230000Z;INTERVAL=1;BYDAY=MO;WKST=SU"],
    ["reordered", "RRULE:UNTIL=20261130T225959Z;FREQ=WEEKLY;BYDAY=MO"],
    ["trailing empty part", "RRULE:FREQ=DAILY;COUNT=4;"],
    ["empty part", "RRULE:FREQ=DAILY;;COUNT=4"],
    ["folded", "RRULE:FREQ=WEEKLY;WKST=MO;\r\n UNTIL=20261130T225959Z;BYDAY=MO"],
  ] as const;
  for (const [source, line] of native) {
    const unfolded = line.replace(/\r\n /g, "");
    const expected = meaning(unfolded);
    const vevent = ["BEGIN:VCALENDAR", "VERSION:2.0", "BEGIN:VEVENT", "UID:native", "DTSTART:20261019T070000Z", "DTEND:20261019T073000Z", line, "SUMMARY:Standup", "END:VEVENT", "END:VCALENDAR", ""].join("\r\n");
    const vtodo = ["BEGIN:VCALENDAR", "VERSION:2.0", "BEGIN:VTODO", "UID:native", "DUE:20261019T160000Z", line, "SUMMARY:Water", "END:VTODO", "END:VCALENDAR", ""].join("\r\n");
    // Import: the stored rule has the native meaning and no ical.js artefact.
    const [imported] = normalizeCaldavResource({ url: "https://dav.example/cal/native.ics", etag: '"1"', data: vevent });
    assert.ok(imported!.recurrence && !imported!.recurrence.includes("undefined"), `${source}: ${imported!.recurrence}`);
    assert.equal(meaning(imported!.recurrence), expected, source);
    const stored = event(imported!.recurrence);
    // Edit: a title change and a full task update keep the native rule.
    assert.deepEqual(nativeRules(patchEventIcal(vevent, { ...stored, title: "Renamed" }, "native", { title: "Renamed" }), "vevent").map(meaning), [expected], source);
    const fullUpdate = patchTaskIcal(vtodo, task(imported!.recurrence), "native");
    assert.deepEqual(nativeRules(fullUpdate, "vtodo").map(meaning), [expected], source);
    assert.ok(!fullUpdate.includes("undefined"), source);
    // Export and the pinned codec write the same rule.
    assert.deepEqual(nativeRules(toVevent(stored).toString(), "vevent").map(meaning), [expected], source);
    assert.deepEqual(nativeRules(toVtodo(task(imported!.recurrence)).toString(), "vtodo").map(meaning), [expected], source);
    assert.match(JSON.stringify(encodeTaskV1("caldav", task(imported!.recurrence), undefined, context).nativePlan.data), /RRULE:/, source);
    const google = googleRules(encodeEventV1("google", stored, undefined, context));
    assert.deepEqual(google.map(meaning), [expected], source);
    assert.ok(google.every(rule => rule.startsWith("RRULE:") && !rule.includes(";;") && !rule.endsWith(";")), source);
  }

  // Stored text that no importer writes now, but rows may still hold.
  for (const [stored, expected] of [
    ["RRULE:FREQ=DAILY;COUNT=4;=undefined", "RRULE:FREQ=DAILY;COUNT=4"],
    ["rrule:FREQ=DAILY;COUNT=4", "RRULE:FREQ=DAILY;COUNT=4"],
    ["RRULE:COUNT=4;\n FREQ=DAILY", "RRULE:FREQ=DAILY;COUNT=4"],
    ["COUNT=4;FREQ=DAILY\nEXDATE:20261020T070000Z", "RRULE:FREQ=DAILY;COUNT=4"],
  ] as const) {
    assert.deepEqual(nativeRules(toVevent(event(stored)).toString(), "vevent").map(meaning), [meaning(expected)], stored);
    assert.deepEqual(nativeRules(toVtodo(task(stored)).toString(), "vtodo").map(meaning), [meaning(expected)], stored);
    const google = googleRules(encodeEventV1("google", event(stored), undefined, context));
    assert.ok(google[0]!.startsWith("RRULE:") && !google[0]!.includes("undefined"), stored);
    assert.equal(meaning(google[0]!), meaning(expected), stored);
  }
  // A space after the colon or before a part is no part of the rule.
  for (const stored of ["RRULE: FREQ=DAILY;COUNT=4", "FREQ=DAILY; COUNT=4"]) {
    assert.deepEqual(nativeRules(toVevent(event(stored)).toString(), "vevent"), ["RRULE:FREQ=DAILY;COUNT=4"], stored);
    assert.deepEqual(googleRules(encodeEventV1("google", event(stored), undefined, context)), ["RRULE:FREQ=DAILY;COUNT=4"], stored);
  }
  console.log("Recurrence rules of Apple, Google, Outlook and odd stored forms: import, edit and export keep the rule: OK");
}
main().catch(error => { console.error(error); process.exitCode = 1; });
