import type { TimeSpan } from "./free-time";
import { mostAtOnce, overlapGroups, placeOverlaps, TOO_MANY_AT_ONCE, type OverlapItem, type PlacedBlock } from "./overlaps";

export type DayRunRow<E extends OverlapItem, K extends { id: string; at: number }> =
  | {
      kind: "events";
      start: number;
      end: number;
      /** Side by side, each in its column. */
      blocks: PlacedBlock<E>[];
    }
  /** Four or more at once, under each other. The start is written once for those that share it. */
  | { kind: "event-list"; start: number; end: number; items: { item: E; writeStart: boolean }[] }
  | { kind: "task"; start: number; task: K }
  | {
      kind: "free";
      start: number;
      end: number;
      /** The end is not where the next row begins, as with an invitation inside, so the row says it. */
      writeEnd: boolean;
      /** The start is not where the row above ended, so the row says it. */
      writeStart: boolean;
    }
  | { kind: "unknown"; start: number; end: number };

/**
 * A day on the phone: what follows what, and how long I am free in between.
 *
 * `events` are the drawn timed blocks, `time` the split of that day from
 * `freeTime`. They differ on purpose: what is drawn need not take my time, and
 * what is off still does. Free time shows only between events, so it ends at the
 * last one even if that takes no time, and only what is left of it. A task has a place in the day but does not divide the free time.
 * `freeAllDay` is a loaded day with no timed event and nothing that takes time.
 */
export function dayRun<E extends OverlapItem, K extends { id: string; at: number }>(
  events: readonly E[],
  tasks: readonly K[],
  time: readonly TimeSpan[],
  now: number,
): { rows: DayRunRow<E, K>[]; freeAllDay: boolean } {
  const groups = overlapGroups(events).map(items => ({ items, start: items[0].start, end: Math.max(...items.map(item => item.end)) }));
  const firstEnd = groups[0]?.end, lastStart = groups[groups.length - 1]?.start;
  const rows: DayRunRow<E, K>[] = groups.map(({ items, start, end }) => {
    return mostAtOnce(items) < TOO_MANY_AT_ONCE
      ? { kind: "events", start, end, blocks: placeOverlaps(items, "beside").blocks }
      : { kind: "event-list", start, end, items: items.map((item, index) => ({ item, writeStart: item.start !== items[index - 1]?.start })) };
  });
  for (const span of time) {
    if (span.kind === "unknown") rows.push({ kind: "unknown", start: span.start, end: span.end });
    if (span.kind !== "free" || firstEnd === undefined || lastStart === undefined) continue;
    // Free time that began before the first event is counted from its end.
    const begins = events.some(event => event.start < span.start) ? span.start : firstEnd;
    const start = Math.max(begins, now);
    const end = Math.min(span.end, lastStart);
    if (start >= end) continue;
    rows.push({ kind: "free", start, end, writeStart: false, writeEnd: false });
  }
  for (const task of tasks) rows.push({ kind: "task", start: task.at, task });

  const rank = { unknown: 0, free: 1, task: 2, events: 3, "event-list": 3 };
  rows.sort((a, b) => a.start - b.start || rank[a.kind] - rank[b.kind]);
  let ended = -Infinity;
  rows.forEach((row, index) => {
    if (row.kind === "task") return;
    if (row.kind === "free") {
      row.writeStart = ended > row.start || (ended < row.start && row.start !== now);
      row.writeEnd = rows.slice(index + 1).find(next => next.kind !== "task")?.start !== row.end;
    }
    ended = Math.max(ended, row.end);
  });
  return { rows, freeAllDay: events.length === 0 && time.length > 0 && time.every(span => span.kind === "free") };
}
