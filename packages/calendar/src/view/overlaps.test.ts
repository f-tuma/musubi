import assert from "node:assert/strict";
import { mostAtOnce, overlapGroups, placeOverlaps, type OverlapItem } from "./overlaps";

const item = (id: string, from: number, to: number, calendarIndex = 0): OverlapItem => ({ id, start: from * 60, end: to * 60, calendarIndex });
const shape = (items: OverlapItem[], style: Parameters<typeof placeOverlaps>[1]) => {
  const placed = placeOverlaps(items, style);
  return {
    blocks: placed.blocks.map(({ item: { id }, step, until, steps, beside }) => `${id} ${step}-${until}/${steps}${beside.count > 1 ? ` ${beside.index + 1}of${beside.count}` : ""}`),
    more: placed.more.map(card => `${card.items.map(({ id }) => id).join(",")} ${card.start / 60}-${card.end / 60}`),
  };
};

// Thursday of the busy week: three at once make three steps.
const thursday = [item("demo", 10, 11.5, 2), item("pohovor", 9.5, 10.5, 1), item("priprava", 9, 11)];
assert.deepEqual(shape(thursday, "steps"), { blocks: ["priprava 0-3/3", "pohovor 1-3/3", "demo 2-3/3"], more: [] });
assert.deepEqual(shape(thursday, "beside").blocks, ["priprava 0-1/3", "pohovor 1-2/3", "demo 2-3/3"]);

// One after another is not an overlap, one minute into it is.
assert.deepEqual(shape([item("a", 9, 10), item("b", 10, 11)], "steps").blocks, ["a 0-1/1", "b 0-1/1"]);
assert.equal(overlapGroups([item("a", 9, 10 + 1 / 60), item("b", 10, 11)]).length, 1);
assert.equal(mostAtOnce([item("a", 9, 9), item("b", 9, 9)]), 2, "no length still needs room");

// A later block on an earlier step does not cover the one beside it.
assert.deepEqual(shape([item("a", 9, 10), item("b", 9.5, 12), item("c", 10, 11)], "steps").blocks, ["a 0-2/2", "b 1-2/2", "c 0-1/2"]);

// Same start: longest first, then the left column. The phone puts them side by side.
const same = [item("short", 9, 10, 0), item("right", 9, 11, 1), item("left", 9, 11, 0)];
assert.deepEqual(shape(same, "steps").blocks, ["left 0-3/3", "right 1-3/3", "short 2-3/3"]);
assert.deepEqual(shape([item("a", 9, 10, 1), item("b", 9, 10, 0)], "steps").blocks, ["b 0-2/2", "a 1-2/2"], "the left column, not the id");
assert.deepEqual(shape(same, "phone-week").blocks, ["left 0-1/1 1of3", "right 0-1/1 2of3", "short 0-1/1 3of3"]);
assert.deepEqual(shape([...same.slice(1), item("later", 10, 11)], "phone-week").blocks, ["left 0-2/2 1of2", "right 0-2/2 2of2", "later 1-2/2"]);

// Four and more: the first one and a card in a week, all of them in a day.
const five = [0, 1, 2, 3, 4].map(index => item(`e${index}`, 9, index ? 10 : 10.5, index));
assert.deepEqual(shape([...five.slice(0, 4), item("e4", 10, 11)], "steps"), { blocks: ["e0 0-1/2", "e4 1-2/2"], more: ["e1,e2,e3 9-10"] },
  "what begins when the crowd ends is not folded with it");
assert.deepEqual(shape(five, "steps"), { blocks: ["e0 0-1/2"], more: ["e1,e2,e3,e4 9-10"] });
assert.deepEqual(shape(five, "phone-week"), { blocks: ["e0 0-1/2"], more: ["e1,e2,e3,e4 9-10"] });
assert.deepEqual(shape(five, "beside").blocks, five.map((_, index) => `e${index} ${index}-${index + 1}/5`));
// Four in a row that never meet by four stay blocks.
assert.equal(shape([item("a", 9, 11), item("b", 10, 12), item("c", 11, 13), item("d", 12, 14)], "steps").more.length, 0);
// A long day with one crowded hour folds that hour only.
assert.deepEqual(shape([item("fair", 8, 18), item("lunch", 15, 16), ...five.slice(1, 4)], "steps"),
  { blocks: ["fair 0-1/2", "lunch 1-2/2"], more: ["e1,e2,e3 9-10"] });

console.log("view overlaps: ok");
