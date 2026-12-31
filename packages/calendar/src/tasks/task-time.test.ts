import assert from "node:assert/strict";
import { dayStart, type Span } from "../view/days";
import { freeTime } from "../view/free-time";
import { fitsInto, offerTimes, placeInto, reservedTime } from "./task-time";

const HOUR = 3_600_000, PRAGUE = "Europe/Prague", wednesday = Date.UTC(2027, 0, 6) / 86_400_000;
const at = (day: number, hour: number) => dayStart(wednesday + day, PRAGUE) + hour * HOUR;
const span = (day: number, from: number, to: number): Span => ({ start: at(day, from), end: at(day, to) });
const range = { start: at(0, 0), end: at(4, 0) };
const show = (offers: ReturnType<typeof offerTimes>) => offers.map(({ start, end, day, freeMinutes }) => {
  const hour = (instant: number) => (instant - at(day - wednesday, 0)) / HOUR;
  return `${day - wednesday} ${hour(start)}-${hour(end)} of ${freeMinutes}`;
});

// "When do you have time?" as on the board, at 11:24 and for one hour.
const busy = [span(0, 11, 12), span(0, 12.5, 13.5), span(0, 15, 16), span(0, 18.5, 20), span(1, 9, 11), span(1, 16, 17), span(1, 20, 21.5), span(2, 9, 10), span(2, 12, 13)];
const now = at(0, 11.4), view = { now, timeZone: PRAGUE };
const week = freeTime(range, busy, [range]);
assert.deepEqual(show(offerTimes(week, 60, view)), ["0 13.5-14.5 of 90", "0 16-17 of 150", "1 11-12 of 300", "2 10-11 of 120"]);
assert.deepEqual(show(offerTimes(week, 30, view)).slice(0, 2), ["0 12-12.5 of 30", "0 13.5-14 of 90"]);
assert.deepEqual(show(offerTimes(week, 60, { ...view, before: at(0, 24) })), ["0 13.5-14.5 of 90", "0 16-17 of 150"], "not past the last day for it");
assert.deepEqual(show(offerTimes(week, 60, { ...view, now: at(0, 13.6) }))[0], "0 13.75-14.75 of 75", "from the next quarter");
assert.deepEqual(offerTimes(freeTime(range, busy, []), 30, view), [], "nothing where the calendars are not loaded");
assert.deepEqual(show(offerTimes(freeTime(range, [], [range]), 120, view)), ["0 11.5-13.5 of 510", "1 9-11 of 660", "2 9-11 of 660", "3 9-11 of 660"]);
// The hour is the one on the clock also on the day it changes.
const change = Date.UTC(2027, 2, 28) / 86_400_000, whole = { start: dayStart(change, PRAGUE), end: dayStart(change + 1, PRAGUE) };
assert.equal(offerTimes(freeTime(whole, [], [whole]), 60, { now: whole.start, timeZone: PRAGUE })[0].start, whole.start + 8 * HOUR);

// Dropped into free time: at the nearest quarter, never past its end.
const free = span(0, 13.5, 15);
assert.deepEqual(placeInto(free, 60, at(0, 13.9)), span(0, 14, 15));
assert.deepEqual(placeInto(free, 60, at(0, 14.8)), span(0, 14, 15));
assert.deepEqual(placeInto(free, 90), free);
assert.equal(placeInto(free, 91), null);
assert.deepEqual(placeInto(free, null), span(0, 13.5, 14));
assert.deepEqual(fitsInto([30, null, 120, 90], free, minutes => minutes), [30, null, 90]);

// Time is taken only by a time and a length, until the task is done.
const doIt = { day: wednesday, at: at(0, 16.5) }, dates = { doIt, latest: null };
assert.deepEqual(reservedTime({ status: "needs-action" }, dates, 60), span(0, 16.5, 17.5));
assert.equal(reservedTime({ status: "needs-action" }, dates, null), null);
assert.equal(reservedTime({ status: "completed" }, dates, 60), null);
assert.equal(reservedTime({ status: "needs-action" }, { doIt: { ...doIt, at: null }, latest: null }, 60), null);

console.log("task time: ok");
