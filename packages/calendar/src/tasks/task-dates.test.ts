import assert from "node:assert/strict";
import { dayAt, dayStart } from "../view/days";
import { datesInList, isPastLatest, movedToDay, providerKeeps, taskDates, taskDay, withTaskDates, type DatedTask, type TaskPlace } from "./task-dates";

const DAY = 86_400_000, HOUR = 3_600_000, PRAGUE = "Europe/Prague", LA = "America/Los_Angeles";
const day = (date: number) => Date.UTC(2027, 0, date) / DAY;
const allDay = (start: number | null, due: number | null): DatedTask =>
  ({ start: start && new Date(day(start) * DAY), due: due && new Date(day(due) * DAY), isAllDay: true }) as DatedTask;
const google: TaskPlace = { provider: "google", timeZone: PRAGUE }, icloud: TaskPlace = { provider: "caldav", timeZone: PRAGUE };
const at = (date: number, hour: number, zone = PRAGUE) => dayStart(day(date), zone) + hour * HOUR;

// The one day of a Google list is when I will do it. Elsewhere `due` is the deadline.
const sixth = { day: day(6), at: null }, eighth = { day: day(8), at: null };
assert.deepEqual(taskDates(allDay(null, 6), google), { doIt: sixth, latest: null });
assert.deepEqual(taskDates(allDay(null, 6), icloud), { doIt: null, latest: sixth });
assert.deepEqual(taskDates(allDay(6, 8), icloud), { doIt: sixth, latest: eighth });
assert.deepEqual(taskDates(allDay(6, 8), google), { doIt: sixth, latest: eighth }, "two days set earlier both stay");

// A time on a Google task: Google keeps its day in every zone, the time stays here,
// and someone elsewhere still sees one date.
for (const zone of [PRAGUE, LA, "Pacific/Auckland", "Asia/Kathmandu"]) for (const hour of [0.5, 9, 18, 23.5]) {
  const place = { provider: "google", timeZone: zone };
  const doIt = { day: day(6), at: at(6, hour, zone) };
  const saved = withTaskDates(allDay(null, 4), { doIt }, place)!;
  assert.equal(saved.due!.toISOString().slice(0, 10), "2027-01-06", `${zone} ${hour}`);
  assert.deepEqual(taskDates(saved, place), { doIt, latest: null }, `${zone} ${hour}`);
  for (const viewer of [PRAGUE, LA, "Pacific/Auckland"]) {
    assert.deepEqual(taskDates(saved, { provider: "google", timeZone: viewer }), { doIt: { day: dayAt(doIt.at, viewer), at: doIt.at }, latest: null }, `${zone} ${hour} seen in ${viewer}`);
  }
}
// Google then moves the day: the pull writes `due` and all-day, the old time is over.
const timed = withTaskDates(allDay(null, 6), { doIt: { day: day(6), at: at(6, 14) } }, google)!;
assert.deepEqual(taskDates({ ...timed, due: new Date(day(9) * DAY), isAllDay: true }, google), { doIt: { day: day(9), at: null }, latest: null });
assert.deepEqual(withTaskDates(timed, { doIt: null }, google), { start: null, due: null, isAllDay: false });

// A time beside a day elsewhere: the day keeps its last minute and reads back as a day.
const mixed = withTaskDates(allDay(null, 8), { doIt: { day: day(6), at: at(6, 14) } }, icloud)!;
assert.deepEqual([mixed.start!.getTime(), mixed.due!.getTime(), mixed.isAllDay], [at(6, 14), at(9, 0) - 60_000, false]);
assert.deepEqual(taskDates(mixed, icloud), { doIt: { day: day(6), at: at(6, 14) }, latest: eighth });
// A plan past the deadline takes it along, one on its day does not.
assert.deepEqual(withTaskDates(allDay(6, 8), { doIt: { day: day(9), at: null } }, icloud), { start: new Date(day(9) * DAY), due: new Date(day(9) * DAY), isAllDay: true });
assert.deepEqual(taskDates(withTaskDates(mixed, { doIt: { day: day(8), at: at(8, 23) } }, icloud)!, icloud).latest, eighth);

// The extra dates of a rule turn with it, and what cannot turn is not saved.
const rule = { ...allDay(null, 6), recurrence: "RDATE;VALUE=DATE:20270113" };
assert.match(withTaskDates(rule, { doIt: { day: day(6), at: at(6, 14) } }, icloud)!.recurrence!, /20270112T230000Z/);
assert.equal(withTaskDates({ ...rule, recurrence: "RDATE;VALUE=PERIOD:20270113T000000Z/PT1H" }, { doIt: { day: day(6), at: at(6, 14) } }, icloud), null);

// To another provider the task means what it meant on the screen.
assert.deepEqual(datesInList(allDay(null, 6), google, icloud), { patch: { start: new Date(day(6) * DAY), due: null, isAllDay: true }, drops: null });
assert.deepEqual(datesInList(allDay(6, null), icloud, google), { patch: { start: null, due: new Date(day(6) * DAY), isAllDay: true }, drops: null });
assert.deepEqual(datesInList(allDay(6, 8), icloud, google), { patch: { start: null, due: new Date(day(6) * DAY), isAllDay: true }, drops: "latest" });
assert.deepEqual(datesInList(allDay(null, 8), icloud, google), { patch: { start: null, due: new Date(day(8) * DAY), isAllDay: true }, drops: "latest" });

// Only "at the latest" can be missed, a day after it ends and a time at once.
const past = (task: DatedTask, now: number, place = icloud) => isPastLatest(taskDates(task, place), now, PRAGUE);
assert.equal(past(allDay(4, 6), at(6, 23.9)), false);
assert.equal(past(allDay(4, 6), at(7, 0)), true);
assert.equal(past(allDay(null, 4), at(6, 12), google), false);
assert.equal(past({ start: null, due: new Date(at(6, 12)), isAllDay: false }, at(6, 12.1)), true);

// To today: the time of day stays, also over the clock change of 28 March.
const march = Date.UTC(2027, 2, 27) / DAY;
const before = { start: new Date(dayStart(march, PRAGUE) + 14 * HOUR), due: null, isAllDay: false };
assert.equal(movedToDay(before, march + 1, icloud)!.start!.getTime(), dayStart(march + 1, PRAGUE) + 13 * HOUR);
assert.deepEqual(movedToDay(allDay(4, 8), day(6), icloud), { start: new Date(day(6) * DAY), due: new Date(day(8) * DAY), isAllDay: true });
assert.deepEqual(movedToDay(allDay(null, 4), day(6), icloud)!.due, new Date(day(6) * DAY));
assert.equal(movedToDay({ ...allDay(4, null), recurrence: "RRULE:FREQ=DAILY" }, day(6), icloud), null);
assert.equal(movedToDay(allDay(null, null), day(6), icloud), null);
assert.equal(taskDay(taskDates(allDay(null, null), icloud)), null);

assert.deepEqual([providerKeeps("doIt", "google"), providerKeeps("time", "google"), providerKeeps("length", null), providerKeeps("length", "caldav")], [true, false, true, true]);

console.log("task dates: ok");
