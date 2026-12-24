import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import ICAL from "ical.js";
import { eq } from "drizzle-orm";
import { createCalendar, createEvent, db, user } from "@musubi/db";
import { handlerExportCalendar } from "./calendars";

// One recurrence line no writer understands never fails the export of its
// calendar: odd lines are written as stored, the rest of the calendar too.
async function main() {
  assert.equal(process.env.ENVIRONMENT, "test");
  const owner = `calendar-export-${randomUUID()}`;
  await db.insert(user).values({ id: owner, name: owner, email: `${owner}@federated.invalid`, isExternal: true });
  try {
    const calendar = await createCalendar({ creatorID: owner, name: "Mixed", color: "red" });
    const rules = [null, "RRULE:FREQ=WEEKLY;BYDAY=MO", "RRULE:FREQ=DAILY;COUNT=4;=undefined",
      "RRULE:FREQ=DAILY;COUNT=4\nEXRULE:FREQ=WEEKLY;COUNT=2", "RRULE;X-P=1:FREQ=DAILY;COUNT=4", "RRULE: FREQ=DAILY;COUNT=4", "RRULE:FREQ=DAILY\nEXDATE;TZID=Europe/Prague:20261020T090000", "RRULE:FREQ=DAILY\nRDATE;VALUE=PERIOD:20261020T090000Z/PT1H"];
    for (const [index, recurrence] of rules.entries())
      await createEvent({ id: randomUUID(), creatorID: owner, organizer: owner, title: `Event ${index}`, color: "red", start: new Date("2026-10-19T07:00:00Z"), end: new Date("2026-10-19T07:30:00Z"), recurrence }, [calendar.id]);
    let body = "", status = 0;
    const res = { setHeader() { return res; }, status(code: number) { status = code; return res; }, send(value: string) { body = value; return res; } };
    await handlerExportCalendar({ params: { id: calendar.id }, user: { id: owner } } as never, res as never);
    assert.equal(status, 200);
    const events = new ICAL.Component(ICAL.parse(body)).getAllSubcomponents("vevent");
    assert.equal(events.length, rules.length);
    for (const line of ["EXRULE:FREQ=WEEKLY;COUNT=2", "RRULE;X-P=1:FREQ=DAILY;COUNT=4"]) assert.ok(body.includes(line), line);
    // A zoned date goes out as the same UTC moment; a period list as text.
    assert.ok(body.includes("EXDATE:20261020T070000Z"));
    assert.deepEqual(events.map(event => event.getFirstPropertyValue("x-musubi-recurrence")).filter(Boolean), ["RDATE;VALUE=PERIOD:20261020T090000Z/PT1H"]);
    assert.ok(!body.includes("undefined") && !body.includes("FREQ=null"));
    assert.equal(events.filter(event => event.hasProperty("rrule")).length, rules.length - 1);
    console.log("Calendar export with odd recurrence lines among normal events: every event written, odd lines as stored: OK");
  } finally { await db.delete(user).where(eq(user.id, owner)); }
}
main().finally(() => db.$client.end());
