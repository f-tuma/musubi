import assert from "node:assert/strict";
import { ALL_DAY_FOLD, packDayBars, type DayBarFold, type DayBarItem } from "./day-bars";
import { dayAt, daySpan, eventDays } from "./days";

const DAY = 86_400_000, HOUR = 3_600_000, PRAGUE = "Europe/Prague";
const january = (day: number) => Date.UTC(2027, 0, day) / DAY;
const item = (id: string, first: number, last: number, calendarIndex = 0, over: Partial<DayBarItem> = {}): DayBarItem =>
  ({ id, startDay: january(first), endDay: january(last) + 1, calendarIndex, ...over });
const rows = (packed: ReturnType<typeof packDayBars>) => packed.bars.map(bar => `${bar.item.id}:${bar.row}`);

// The busy week of 4 to 10 January from the board.
const week = { startDay: january(4), days: 7, today: january(6) };
const board = [
  item("mama", 8, 8, 0), item("uzaverka", 8, 8, 1), item("skoleni", 7, 7, 4), item("krale", 6, 6, 6),
  item("plasty", 5, 5, 7), item("jana", 7, 8, 5), item("ondrej", 5, 7, 5), item("klara", 4, 13, 5),
  item("cestmir", 8, 8, 6), item("ukol", 4, 4, 0, { isTask: true }), item("elsewhere", 11, 11),
];
const web = packDayBars(board, week, ALL_DAY_FOLD.web);
assert.deepEqual(rows(web), ["klara:0", "ondrej:1", "jana:2", "mama:1", "skoleni:3", "krale:2", "plasty:2", "ukol:1"]);
assert.deepEqual(web.hidden.map(day => day.map(hidden => hidden.id)), [[], [], [], [], ["uzaverka", "cestmir"], [], []]);
assert.equal(web.rows, 4);
const klara = web.bars[0];
assert.deepEqual([klara.startCol, klara.endCol, klara.continuesBefore, klara.continuesAfter, klara.lastDay, klara.pastCols],
  [0, 7, false, true, january(13), 2]);
assert.equal(web.bars.find(bar => bar.item.id === "plasty")!.pastCols, 1, "a past bar is past whole");

const phone = packDayBars(board, week, ALL_DAY_FOLD.phoneWeek);
assert.deepEqual(phone.hidden.map(day => day.length), [0, 0, 0, 1, 2, 0, 0], "more 1 and more 2 below three rows");
assert.equal(phone.rows, 3);
const open = packDayBars(board, week, null);
assert.equal(open.bars.length, 10);
assert.equal(open.rows, 5);

// One day: what starts on it, then what goes on. Five make two and "more 3".
const friday = packDayBars(board, { ...week, startDay: january(8), days: 1 }, ALL_DAY_FOLD.phoneDay);
assert.deepEqual(rows(friday), ["mama:0", "uzaverka:1"]);
assert.deepEqual(friday.hidden[0].map(hidden => hidden.id), ["cestmir", "klara", "jana"]);

// Exactly as many as fit folds nothing; one more folds two.
const pile = (count: number) => Array.from({ length: count }, (_, index) => item(`e${index}`, 6, 6, index));
assert.equal(packDayBars(pile(4), week, ALL_DAY_FOLD.web).hidden.flat().length, 0);
assert.equal(packDayBars(pile(5), week, ALL_DAY_FOLD.web).hidden.flat().length, 2);
// A bar in the last row goes from all its days when one of them needs "more" there.
const across = packDayBars([
  item("long", 5, 8, 0), item("pair", 5, 6, 1), item("last", 6, 7, 2), item("extra", 6, 6, 3),
], week, { rows: 3, more: "last-row" });
assert.deepEqual(rows(across), ["long:0", "pair:1"]);
assert.deepEqual(across.hidden.map(day => day.map(hidden => hidden.id)), [[], [], ["last", "extra"], ["last"], [], [], []]);
assert.deepEqual(packDayBars([], week, ALL_DAY_FOLD.web), { bars: [], rows: 0, hidden: [[], [], [], [], [], [], []] });
// The month: timed events last, by their start.
assert.deepEqual(rows(packDayBars([
  item("late", 6, 6, 0, { startsAt: 20 }), item("early", 6, 6, 9, { startsAt: 9 }),
  item("task", 6, 6, 0, { isTask: true }), item("whole", 6, 6, 9),
], week, null)), ["whole:0", "task:1", "early:2", "late:3"]);

// Days: the stored last day is included, the packed end is not.
const days = (start: number, end: number, isAllDay: boolean, zone = PRAGUE) => {
  const range = eventDays({ start: new Date(start), end: new Date(end), isAllDay }, zone);
  return [range.startDay, range.endDay];
};
assert.deepEqual(days(january(7) * DAY, january(8) * DAY, true, "Pacific/Auckland"), [january(7), january(9)]);
assert.deepEqual(days(january(7) * DAY, january(7) * DAY, true, "America/Los_Angeles"), [january(7), january(8)]);
assert.deepEqual(days(january(7) * DAY + 21 * HOUR, january(7) * DAY + 23 * HOUR, false), [january(7), january(8)], "ends at midnight in Prague");
assert.deepEqual(days(january(7) * DAY + 21 * HOUR, january(7) * DAY + 23 * HOUR + 1, false), [january(7), january(9)]);
assert.deepEqual(days(january(7) * DAY + 23 * HOUR, january(7) * DAY + 23 * HOUR, false), [january(8), january(9)], "no length");
const length = (year: number, month: number, day: number, zone: string) => {
  const span = daySpan(Date.UTC(year, month, day) / DAY, zone);
  return (span.end - span.start) / HOUR;
};
assert.deepEqual([length(2027, 2, 28, PRAGUE), length(2027, 9, 31, PRAGUE), length(2027, 5, 1, PRAGUE)], [23, 25, 24]);
const cairo = Date.UTC(2027, 3, 30) / DAY;
assert.equal(length(2027, 3, 30, "Africa/Cairo"), 23, "midnight is skipped");
assert.equal(dayAt(daySpan(cairo, "Africa/Cairo").start, "Africa/Cairo"), cairo);

// Property: for any items and fold, bars never meet, rows stay put when folding,
// every item is drawn whole or named hidden on each of its days, and nothing
// folds when all of it fits.
let seed = 20270106;
const random = (below: number) => {
  seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
  return Math.floor((seed / 2_147_483_648) * below);
};
for (let round = 0; round < 2_000; round++) {
  const count = [1, 3, 7][random(3)], view = { startDay: january(4), days: count, today: january(random(12)) };
  const items = Array.from({ length: random(14) }, (_, index) => {
    const first = 1 + random(12);
    return item(`i${index}`, first, first + (random(3) ? 0 : random(9)), random(5), { isTask: random(5) === 0 });
  });
  const fold: DayBarFold = { rows: 1 + random(4), more: random(2) ? "last-row" : "below" };
  const folded = packDayBars(items, view, fold), whole = packDayBars(items, view, null);
  const shuffled = packDayBars([...items].reverse(), view, fold);
  assert.deepEqual(shuffled, folded, "the order of the input does not matter");
  const cells = new Set<string>();
  for (const bar of folded.bars) {
    assert.equal(bar.row, whole.bars.find(other => other.item === bar.item)!.row);
    assert.ok(bar.row < folded.rows && folded.rows <= fold.rows);
    for (let col = bar.startCol; col < bar.endCol; col++) {
      assert.ok(!cells.has(`${col}:${bar.row}`), "bars never meet");
      cells.add(`${col}:${bar.row}`);
    }
  }
  for (let col = 0; col < count; col++) {
    const day = view.startDay + col;
    const here = items.filter(one => one.startDay <= day && one.endDay > day);
    const visible = folded.bars.filter(bar => bar.startCol <= col && bar.endCol > col).map(bar => bar.item);
    assert.deepEqual([...visible, ...folded.hidden[col]].map(one => one.id).sort(), here.map(one => one.id).sort());
    if (fold.more === "last-row" && folded.hidden[col].length) assert.ok(!cells.has(`${col}:${fold.rows - 1}`), "room for more");
  }
  const tallest = Math.max(0, ...whole.bars.map(bar => bar.row + 1));
  if (tallest <= fold.rows) assert.equal(folded.hidden.flat().length, 0, "all fit, nothing folds");
}

console.log("view day bars: ok");
