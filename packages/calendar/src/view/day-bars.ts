import type { DayNumber, DayRange } from "./days";

export type DayBarItem = DayRange & {
  id: string;
  /** Position of its calendar in the left column. */
  calendarIndex: number;
  /** Tasks come after all events. */
  isTask?: boolean;
  /** Set for a timed event, which the month lists after everything all-day, by its start. */
  startsAt?: number;
};

export type DayBar<T extends DayBarItem> = {
  item: T;
  row: number;
  /** Columns of the shown days, `endCol` exclusive. */
  startCol: number;
  endCol: number;
  /** A straight edge: the item begins or goes on outside the shown days. */
  continuesBefore: boolean;
  continuesAfter: boolean;
  /** The last day it lasts, included, for "until" beside a straight right edge. */
  lastDay: DayNumber;
  /** How many of its shown columns, from the left, are before today. */
  pastCols: number;
};

export type DayBars<T extends DayBarItem> = {
  bars: DayBar<T>[];
  /** Rows the bars take, 0 when there are none and no space is left for them. */
  rows: number;
  /** For each shown day the items without a bar, in packing order: their shapes
   * and count are its "more". */
  hidden: T[][];
};

/** How many rows show, and whether "more" takes the last of them or stands below. */
export type DayBarFold = { rows: number; more: "last-row" | "below" };

export const ALL_DAY_FOLD = {
  web: { rows: 4, more: "last-row" },
  phoneDay: { rows: 3, more: "last-row" },
  phoneWeek: { rows: 3, more: "below" },
} as const satisfies Record<string, DayBarFold>;

/**
 * Rows for the all-day items of the shown days. An item keeps one row across all
 * its days. Longer items come first, measured whole and not by their shown part,
 * then the order of the left column; tasks are last. When one day is shown, what
 * starts on it comes before what only goes on.
 *
 * A day whose items fit folds nothing. Otherwise `hidden` has what the day does
 * not draw, and an item is never drawn on only some of its shown days.
 * `fold: null` is the unfolded state.
 */
export function packDayBars<T extends DayBarItem>(
  items: readonly T[],
  view: { startDay: DayNumber; days: number; today: DayNumber },
  fold: DayBarFold | null,
): DayBars<T> {
  const { startDay, days, today } = view, viewEnd = startDay + days;
  const goesOn = (item: T) => days === 1 && item.startDay < startDay;
  const group = (item: T) => (item.startsAt !== undefined ? 2 : item.isTask ? 1 : 0);
  const sorted = items
    .filter(item => item.startDay < viewEnd && item.endDay > startDay)
    .sort((a, b) =>
      group(a) - group(b)
      || (a.startsAt ?? 0) - (b.startsAt ?? 0)
      || Number(goesOn(a)) - Number(goesOn(b))
      || b.endDay - b.startDay - (a.endDay - a.startDay)
      || a.calendarIndex - b.calendarIndex
      || a.startDay - b.startDay
      || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const taken: boolean[][] = [];
  const rowsOfDay = new Array<number>(days).fill(0);
  const placed = sorted.map((item): DayBar<T> => {
    const startCol = Math.max(item.startDay, startDay) - startDay;
    const endCol = Math.min(item.endDay, viewEnd) - startDay;
    let row = 0;
    while (taken[row]?.slice(startCol, endCol).some(Boolean)) row++;
    (taken[row] ??= new Array<boolean>(days).fill(false)).fill(true, startCol, endCol);
    for (let col = startCol; col < endCol; col++) rowsOfDay[col] = Math.max(rowsOfDay[col], row + 1);
    return {
      item, row, startCol, endCol,
      continuesBefore: item.startDay < startDay,
      continuesAfter: item.endDay > viewEnd,
      lastDay: item.endDay - 1,
      pastCols: Math.min(Math.max(today - startDay - startCol, 0), endCol - startCol),
    };
  });

  const isHidden = (bar: DayBar<T>) => {
    if (!fold || bar.row < fold.rows - 1) return false;
    if (bar.row >= fold.rows) return true;
    // The last row of a day with more below it belongs to "more".
    return fold.more === "last-row" && rowsOfDay.slice(bar.startCol, bar.endCol).some(rows => rows > fold.rows);
  };
  const hidden: T[][] = Array.from({ length: days }, () => []);
  const bars = placed.filter(bar => {
    if (!isHidden(bar)) return true;
    for (let col = bar.startCol; col < bar.endCol; col++) hidden[col].push(bar.item);
    return false;
  });
  const drawn = Math.max(0, ...bars.map(bar => bar.row + 1));
  return { bars, rows: fold?.more === "last-row" && hidden.some(day => day.length > 0) ? fold.rows : drawn, hidden };
}
