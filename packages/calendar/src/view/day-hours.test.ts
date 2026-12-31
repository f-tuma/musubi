import assert from "node:assert/strict";
import { openHours } from "./day-hours";
import { dayStart } from "./days";

const HOUR = 3_600_000, PRAGUE = "Europe/Prague", monday = Date.UTC(2027, 0, 4) / 86_400_000;
const week = { startDay: monday, days: 7 };
const span = (day: number, from: number, to: number) => ({ start: dayStart(monday + day, PRAGUE) + from * HOUR, end: dayStart(monday + day, PRAGUE) + to * HOUR });
const open = (...spans: { start: number; end: number }[]) => { const { from, to } = openHours(spans, week, PRAGUE); return [from, to]; };

assert.deepEqual(open(), [7, 22]);
assert.deepEqual(open(span(4, 20, 22)), [7, 22], "ends as the night begins");
assert.deepEqual(open(span(4, 20, 22.25)), [7, 23]);
assert.deepEqual(open(span(3, 5, 6)), [5, 22], "one day opens the hours of the whole week");
assert.deepEqual(open(span(3, 6.9, 7)), [6, 22]);
assert.deepEqual(open(span(2, 23, 26)), [0, 24], "over midnight");
assert.deepEqual(open(span(-1, 23, 24), span(7, 0, 5)), [7, 22], "the days beside do not count");
assert.deepEqual(open(span(6, 23, 25)), [7, 24], "its rest is next week");
assert.deepEqual(open(span(1, 23, 23)), [7, 24], "no length still needs its hour");
// 28 March 2027 has no hour from 2 to 3, so five hours after midnight is six o'clock.
const march = Date.UTC(2027, 2, 28) / 86_400_000, midnight = dayStart(march, PRAGUE);
assert.deepEqual(openHours([{ start: midnight + 5 * HOUR, end: midnight + 6 * HOUR }], { startDay: march, days: 1 }, PRAGUE), { from: 6, to: 22 });
const october = Date.UTC(2027, 9, 31) / 86_400_000, repeated = dayStart(october, PRAGUE);
assert.deepEqual(openHours([{ start: repeated + 2.9 * HOUR, end: repeated + 3.1 * HOUR }], { startDay: october, days: 1 }, PRAGUE), { from: 2, to: 22 });

console.log("view day hours: ok");
