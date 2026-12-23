import assert from "node:assert/strict";
import { anyZoneDateTurn, hasRecurrenceDates, retypeRecurrenceDates, taskDatesLeftUnturned, zoneDateTurn } from "./all-day-dates";

// The person's zone: a time becomes its local day (stored as its UTC
// midnight), a day local midnight, one zone across the daylight saving
// change (Prague moves on 25 October 2026).
assert.equal(retypeRecurrenceDates("RRULE:FREQ=DAILY;COUNT=3\nRDATE:20261026T233000Z,20261020T120000Z\nEXDATE:20261025T160000Z", zoneDateTurn("Europe/Prague", true)),
  "RRULE:FREQ=DAILY;COUNT=3\nRDATE:20261027T000000Z,20261020T000000Z\nEXDATE:20261025T000000Z");
assert.equal(retypeRecurrenceDates("RDATE:20261020T000000Z\nRDATE;VALUE=DATE:20261027", zoneDateTurn("Europe/Prague", false)), "RDATE:20261019T220000Z\nRDATE:20261026T230000Z");
// A PERIOD or a kept zone has no answer.
assert.equal(retypeRecurrenceDates("RDATE;VALUE=PERIOD:20261025T160000Z/PT1H", zoneDateTurn("UTC", true)), null);
assert.equal(retypeRecurrenceDates("RDATE;TZID=Europe/Prague:20261027T003000", zoneDateTurn("UTC", true)), null);

// Without the zone: the zones in which the old due and the new due are the
// same day decide; a date that falls on different days in them has no answer.
const toDay = anyZoneDateTurn(new Date("2026-10-19T16:00:00Z"), false, new Date("2026-10-19T00:00:00Z"), true);
assert.equal(retypeRecurrenceDates("RDATE:20261025T160000Z", toDay), "RDATE:20261025T000000Z");
assert.equal(retypeRecurrenceDates("RDATE:20261026T233000Z", toDay), null);
// Back to a time: the new due's wall time on each day, in every possible
// zone; one with a daylight saving change between them disagrees.
const toTime = anyZoneDateTurn(new Date("2026-10-12T00:00:00Z"), true, new Date("2026-10-12T09:15:00Z"), false);
assert.equal(retypeRecurrenceDates("RDATE:20261018T000000Z,20261019T000000Z", toTime), "RDATE:20261018T091500Z,20261019T091500Z");
assert.equal(retypeRecurrenceDates("RDATE:20261027T000000Z", anyZoneDateTurn(new Date("2026-10-12T00:00:00Z"), true, new Date("2026-10-12T07:00:00Z"), false)), null);
assert.equal(anyZoneDateTurn(new Date(0), false, new Date(0), false)(new Date(0)), null);

assert.deepEqual(["RDATE:20261025T160000Z", "EXDATE;VALUE=DATE:20261025", "RRULE:FREQ=DAILY", null].map(hasRecurrenceDates), [true, true, false, false]);
// A client switch that sends the dates as they were: fine only where the
// turn leaves them as they were (London in winter), never when it would
// change them, cannot turn a line, or meets a skipped local midnight.
const allDay = { isAllDay: true, recurrence: "RDATE:20261116T000000Z" }, timed = { isAllDay: false, recurrence: allDay.recurrence };
assert.equal(taskDatesLeftUnturned(allDay, timed, "Europe/London"), false);
assert.equal(taskDatesLeftUnturned(allDay, timed, "Europe/Prague"), true);
assert.equal(taskDatesLeftUnturned(allDay, { isAllDay: false, recurrence: "RDATE:20261115T230000Z" }, "Europe/Prague"), false);
assert.equal(taskDatesLeftUnturned(allDay, allDay, "Europe/Prague"), false);
assert.equal(taskDatesLeftUnturned({ isAllDay: false, recurrence: "RDATE;VALUE=PERIOD:20261025T160000Z/PT1H" }, { isAllDay: true, recurrence: "RDATE;VALUE=PERIOD:20261025T160000Z/PT1H" }, "UTC"), true);
assert.equal(taskDatesLeftUnturned({ isAllDay: true, recurrence: "RDATE:20260906T000000Z" }, { isAllDay: false, recurrence: "RDATE:20260906T000000Z" }, "America/Santiago"), true);
console.log("all-day dates test: OK");
