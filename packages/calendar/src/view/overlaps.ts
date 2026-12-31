export type OverlapItem = {
  id: string;
  start: number;
  /** Where its drawn block ends: a short event is drawn taller than it lasts. */
  end: number;
  /** Position of its calendar in the left column. */
  calendarIndex: number;
};

export type PlacedBlock<T extends OverlapItem> = {
  item: T;
  /** Its step from the left, 0 first, out of `steps`. It is drawn from `step` to
   * `until`, and later blocks lie over earlier ones. */
  step: number;
  until: number;
  steps: number;
  /** Its place among blocks with the same start, which the phone's week draws
   * side by side with their shapes only. `count` is 1 everywhere else. */
  beside: { index: number; count: number };
};

/** The card in place of the blocks that do not fit, on the half beside the first one. */
export type OverlapMore<T extends OverlapItem> = { items: T[]; start: number; end: number };

/**
 * `steps`: the web's week, up to three blocks laid over each other.
 * `beside`: a single day, where every block has its own column, any number of them.
 * `phone-week`: as `steps`, with the same start side by side.
 */
export type OverlapStyle = "steps" | "beside" | "phone-week";

/** This many at once is too many for a column of a week. */
export const TOO_MANY_AT_ONCE = 4;

const endOf = (item: OverlapItem) => Math.max(item.end, item.start + 1);
const meet = (a: OverlapItem, b: OverlapItem) => a.start < endOf(b) && b.start < endOf(a);

function inOrder<T extends OverlapItem>(items: readonly T[]): T[] {
  return [...items].sort((a, b) =>
    a.start - b.start || endOf(b) - endOf(a) || a.calendarIndex - b.calendarIndex || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** Runs of items that overlap one another, directly or through others, each in
 * drawing order: by start, then the longest, then the left column. */
export function overlapGroups<T extends OverlapItem>(items: readonly T[]): T[][] {
  const groups: T[][] = [];
  let end = -Infinity;
  for (const item of inOrder(items)) {
    if (item.start >= end) groups.push([]);
    groups[groups.length - 1].push(item);
    end = Math.max(end, endOf(item));
  }
  return groups;
}

/** The first free column of each interval; their number is how many run at once. */
function columns(spans: readonly { start: number; end: number }[]): { of: number[]; count: number } {
  const ends: number[] = [];
  const of = spans.map(span => {
    const free = ends.findIndex(end => end <= span.start);
    const column = free === -1 ? ends.length : free;
    ends[column] = span.end;
    return column;
  });
  return { of, count: ends.length };
}

export function mostAtOnce(items: readonly OverlapItem[]): number {
  return columns(inOrder(items).map(item => ({ start: item.start, end: endOf(item) }))).count;
}

/** Places the timed blocks of one day. In a week, four at once leave the first
 * block and a card for the others of that time; the rest of the day is not folded. */
export function placeOverlaps<T extends OverlapItem>(
  items: readonly T[],
  style: OverlapStyle,
): { blocks: PlacedBlock<T>[]; more: OverlapMore<T>[] } {
  const more: OverlapMore<T>[] = [];
  const blocks = overlapGroups(items).flatMap(group => {
    if (style === "beside" || mostAtOnce(group) < TOO_MANY_AT_ONCE) return placeGroup(group, style);
    const [first, ...others] = group;
    const kept: T[] = [first], before = more.length;
    for (const part of overlapGroups(others)) {
      if (mostAtOnce([first, ...part]) < TOO_MANY_AT_ONCE) kept.push(...part);
      else more.push({ items: part, start: part[0].start, end: Math.max(...part.map(endOf)) });
    }
    const placed = placeGroup(kept, style);
    // The first block and the card stand side by side, a half each.
    return more.length > before ? [{ ...placed[0], step: 0, until: 1, steps: 2 }, ...placed.slice(1)] : placed;
  });
  return { blocks, more };
}

function placeGroup<T extends OverlapItem>(group: readonly T[], style: OverlapStyle): PlacedBlock<T>[] {
  // The phone's week gives one step to all blocks that start together.
  const units: T[][] = [];
  for (const item of group) {
    const last = units[units.length - 1];
    if (style === "phone-week" && last && last[0].start === item.start) last.push(item);
    else units.push([item]);
  }
  const spans = units.map(unit => ({ start: unit[0].start, end: Math.max(...unit.map(endOf)) }));
  const { of, count: steps } = columns(spans);
  return units.flatMap((unit, at) => {
    // A block never covers one that began before it on a further step.
    const until = Math.min(steps, ...units.flatMap((other, index) =>
      of[index] > of[at] && (style === "beside" || index < at) && unit.some(a => other.some(b => meet(a, b))) ? [of[index]] : []));
    return unit.map((item, index) => ({ item, step: of[at], until, steps, beside: { index, count: unit.length } }));
  });
}
