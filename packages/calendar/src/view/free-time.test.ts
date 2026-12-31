import assert from "node:assert/strict";
import { dayRun } from "./day-run";
import { daySpan } from "./days";
import type { BlockEvent } from "./event-block";
import { busySpans, freeTime, joinOutsideProfile, joinSpans, knownTime, type TimeSpan } from "./free-time";
import type { OverlapItem } from "./overlaps";

const HOUR = 3_600_000, PRAGUE = "Europe/Prague";
const dayNumber = (year: number, month: number, day: number) => Date.UTC(year, month, day) / 86_400_000;
const thursday = daySpan(dayNumber(2027, 0, 7), PRAGUE);
const at = (hour: number) => thursday.start + hour * HOUR;
const event = (from: number, to: number, calendars: string[], over: Partial<BlockEvent> = {}): BlockEvent =>
  ({ start: new Date(at(from)), end: new Date(at(to)), isAllDay: false, isCanceled: false, calendars, originCalendarID: calendars[0], ...over });
const hours = (spans: readonly TimeSpan[]) => spans.map(span => `${span.kind} ${(span.start - thursday.start) / HOUR}-${(span.end - thursday.start) / HOUR}`);

// Thursday of the busy week. Demo is only in a calendar that is not mine, so it is
// free from 11; the trip is all day; the invitation has no answer.
const mine = new Set(["osobni", "prace", "rodina"]);
const invitation = event(14, 15, ["prace"]);
const events = [
  event(9, 11, ["prace"]), event(9.5, 10.5, ["prace"]), event(10, 11.5, ["produkt"]),
  invitation, event(16, 17, ["rodina"]), event(20, 21.5, ["osobni"]),
  event(0, 24, ["osobni"], { isAllDay: true }),
];
const answers = (one: BlockEvent) => (one === invitation ? "unanswered" as const : "accepted" as const);
const taken = busySpans(events, mine, answers);
assert.deepEqual(hours(freeTime(thursday, taken, [thursday])),
  ["free 0-9", "busy 9-11", "free 11-16", "busy 16-17", "free 17-20", "busy 20-21.5", "free 21.5-24"]);
assert.ok(hours(freeTime(thursday, busySpans(events, mine, () => "maybe"), [thursday])).includes("busy 14-15"));
assert.deepEqual(busySpans([event(9, 10, ["produkt", "prace", "osobni"])], mine), [{ start: at(9), end: at(10) }], "counted once");
assert.deepEqual(busySpans([event(9, 10, ["prace"], { isCanceled: true })], mine), []);

// What is not loaded is unknown, and busy where something is known to be there.
assert.deepEqual(hours(freeTime(thursday, taken, [])).filter(span => span.startsWith("free")), []);
assert.deepEqual(hours(freeTime(thursday, [{ start: at(9), end: at(12) }], [{ start: at(-5), end: at(10) }])), ["free 0-9", "busy 9-12", "unknown 12-24"]);
assert.throws(() => freeTime(thursday, [{ start: Number.NaN, end: at(3) }], [thursday]), RangeError);

// Known is what all calendars that take my time have loaded, not what any of them has.
const loaded = new Map([["prace", [{ start: at(0), end: at(12) }]], ["osobni", [{ start: at(6), end: at(9) }, { start: at(9), end: at(20) }]], ["produkt", []]]);
assert.deepEqual(knownTime(thursday, new Set(["prace", "osobni"]), loaded), [{ start: at(6), end: at(12) }]);
assert.deepEqual(knownTime(thursday, new Set(["prace", "rodina"]), loaded), [], "one that is not loaded at all");
assert.deepEqual(knownTime(thursday, new Set(), loaded), [thursday], "nothing takes my time");

// The clock change: a free day has 23 and 25 hours, and a night event its real length.
for (const [month, day, length] of [[2, 28, 23], [9, 31, 25]] as const) {
  const span = daySpan(dayNumber(2027, month, day), PRAGUE);
  const [whole, ...none] = freeTime(span, [], [span]);
  assert.deepEqual([(whole.end - whole.start) / HOUR, none.length], [length, 0]);
}
// The same instant is another day elsewhere: 23:30 in Prague is Friday in Tokyo.
const late = [{ start: at(23.5), end: at(24) }];
const tokyo = daySpan(dayNumber(2027, 0, 7), "Asia/Tokyo");
assert.deepEqual(freeTime(tokyo, late, [tokyo]).map(span => span.kind), ["free"]);

// Outside the profile: what follows on is one block, its events stay reachable.
const outside = joinOutsideProfile([{ id: "b", start: at(10), end: at(11) }, { id: "a", start: at(9), end: at(10) }, { id: "c", start: at(12), end: at(13) }]);
assert.deepEqual(outside.map(block => block.items.map(one => one.id).sort().join()), ["a,b", "c"]);

// The phone's day.
const drawn = (id: string, from: number, to: number): OverlapItem => ({ id, start: at(from), end: at(to), calendarIndex: 0 });
const run = (blocks: OverlapItem[], time: readonly TimeSpan[], now = at(0), tasks: { id: string; at: number }[] = []) => {
  const day = dayRun(blocks, tasks, time, now);
  const hour = (instant: number) => (instant - thursday.start) / HOUR;
  return { ...day, rows: day.rows.map(row => {
    switch (row.kind) {
      case "events": return row.blocks.map(block => block.item.id).join("|");
      case "event-list": return row.items.map(one => `${one.writeStart ? "" : "+"}${one.item.id}`).join("/");
      case "task": return `task ${row.task.id}`;
      case "free": return `free ${row.writeStart ? hour(row.start) : ""}-${row.writeEnd ? hour(row.end) : ""} ${hour(row.end) - hour(row.start)}h`;
      case "unknown": return `unknown ${hour(row.start)}-${hour(row.end)}`;
    }
  }) };
};
const thursdayRows = [drawn("priprava", 9, 11), drawn("pohovor", 9.5, 10.5), drawn("demo", 10, 11.5), drawn("petr", 14, 15), drawn("trida", 16, 17), drawn("volejbal", 20, 21.5)];
const thursdayTime = freeTime(thursday, taken, [thursday]);
assert.deepEqual(run(thursdayRows, thursdayTime).rows,
  ["priprava|pohovor|demo", "free 11-16 5h", "petr", "trida", "free - 3h", "volejbal"], "as on the board");
// Wednesday: a task stands inside the free time and does not divide it.
const free = (...busy: [number, number][]) => freeTime(thursday, busy.map(([from, to]) => ({ start: at(from), end: at(to) })), [thursday]);
assert.deepEqual(run([drawn("fyzio", 15, 16), drawn("vecere", 18.5, 20)], free([15, 16], [18.5, 20]), at(11.4), [{ id: "balik", at: at(16.5) }]).rows,
  ["fyzio", "free - 2.5h", "task balik", "vecere"]);
// What is left of free time, and nothing for what is over.
assert.deepEqual(run([drawn("a", 8, 9), drawn("b", 10, 11), drawn("c", 14, 15)], free([8, 9], [10, 11], [14, 15]), at(12)).rows, ["a", "b", "free - 2h", "c"]);
// Busy time that is not drawn divides the free time, and the rows say where.
assert.deepEqual(run([drawn("a", 8, 9), drawn("b", 16, 17)], free([8, 9], [12, 13], [16, 17])).rows, ["a", "free -12 3h", "free 13- 3h", "b"]);
// A first event that takes no time still has free time after it.
assert.deepEqual(run([drawn("holiday", 9, 10), drawn("b", 16, 17)], free([16, 17])).rows, ["holiday", "free - 6h", "b"]);
// A last event that takes no time still ends it, and nothing is free after the last one.
assert.deepEqual(run([drawn("a", 8, 9), drawn("holiday", 16, 17)], free([8, 9])).rows, ["a", "free - 7h", "holiday"]);
assert.deepEqual(run([drawn("a", 8, 9), drawn("holiday", 9, 10)], free([8, 9])).rows, ["a", "holiday"]);
// Four at once stand under each other, the shared start written once.
assert.deepEqual(run(["a", "b", "c", "d"].map((id, index) => drawn(id, index === 3 ? 9.5 : 9, 11 - index / 10)), free([9, 11])).rows, ["a/+b/+c/d"]);
// An unloaded day never looks free.
assert.deepEqual(run([], freeTime(thursday, [], [])), { rows: ["unknown 0-24"], freeAllDay: false });
assert.deepEqual(run([], free()), { rows: [], freeAllDay: true });
assert.equal(run([], free([9, 10])).freeAllDay, false, "taken by a calendar that is off");

// Property: minute by minute, a time is busy when an event that takes time covers
// it, else free only where loaded, and the parts cover the range without gaps.
let seed = 7012027;
const random = (below: number) => {
  seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
  return Math.floor((seed / 2_147_483_648) * below);
};
for (let round = 0; round < 1_500; round++) {
  const span = () => { const start = random(60) - 10; return { start, end: start + random(20) }; };
  const list = (count: number) => Array.from({ length: random(count) }, span);
  const busy = list(7), known = list(4), range = { start: 0, end: 40 };
  const split = freeTime(range, busy, known);
  assert.equal(split[0].start, range.start);
  assert.equal(split[split.length - 1].end, range.end);
  split.forEach((part, index) => {
    assert.ok(part.start < part.end);
    if (index) assert.ok(split[index - 1].end === part.start && split[index - 1].kind !== part.kind);
  });
  for (let time = 0; time < 40; time++) {
    const covers = (one: { start: number; end: number }) => one.start <= time && time < one.end;
    assert.equal(split.find(covers)!.kind, busy.some(covers) ? "busy" : known.some(covers) ? "free" : "unknown");
  }
  assert.deepEqual(joinSpans([...busy].reverse()), joinSpans(busy));
  assert.deepEqual(freeTime(range, [...busy, ...busy], known), split, "the same event twice changes nothing");
}

console.log("view free time: ok");
