import { dayRun, type TimeSpan } from "@musubi/calendar/view";
import type { TimedItem } from "./items";

/** Sizes of the day at the normal text size. */
const LINE = 44, GAP = 6, LIST_GAP = 3, HOUR_BESIDE = 62;
const MINUTE = 60_000, HOUR = 60 * MINUTE;

/** The event that is being written now, among the others. */
export const DRAFT = "draft";

export type RunItem = Omit<TimedItem, "drawn"> & { drawn: TimedItem["drawn"] | null };

export type DayBox = { key: string; y: number; height: number } & (
  /** `left` and `width` are shares of the width. */
  | { kind: "event"; item: RunItem; layout: "run" | "line" | "column"; left: number; width: number }
  | { kind: "task"; item: TimedItem }
  | { kind: "free"; start: number; end: number; writeRange: boolean }
  | { kind: "unknown" }
);

export type DayLayout = {
  boxes: DayBox[];
  freeAllDay: boolean;
  height: number;
  /** Times beside the run, by the middle of their text. */
  labels: { at: number; y: number }[];
  /** Where now is, or null on other days. */
  now: number | null;
  /** The top of what runs now or comes next. */
  current: number;
};

/**
 * Where everything in the day stands. An event grows with its length only
 * between two limits, so the empty time folds and a long event does not fill
 * the screen. What is at the same time keeps its true proportions.
 *
 * `now` is null on a day that is not today. `scale` is the text size of the phone.
 */
export function layoutDay(events: readonly RunItem[], tasks: readonly TimedItem[], time: readonly TimeSpan[], now: number | null, scale: number): DayLayout {
  const { freeAllDay, rows } = dayRun(events, tasks.map((task) => ({ ...task, at: task.start })), time, now ?? -Infinity);
  const line = LINE + 21 * (scale - 1), text = 16 * scale;
  const boxes: DayBox[] = [], labels: DayLayout["labels"] = [];
  let y = 0, nowY: number | null = null, current: number | null = null;

  for (const row of rows) {
    if (now !== null && nowY === null && row.start >= now) nowY = y - GAP / 2;
    if (now !== null && current === null && (row.start >= now || ("end" in row && row.end > now))) current = y;
    if (row.kind === "free") {
      boxes.push({ end: row.end, height: line, key: `free${row.start}`, kind: "free", start: row.start, writeRange: row.writeEnd || row.writeStart, y });
      y += line + GAP;
    } else if (row.kind === "unknown") {
      boxes.push({ height: line, key: `unknown${row.start}`, kind: "unknown", y });
      y += line + GAP;
    } else if (row.kind === "task") {
      boxes.push({ height: line, item: row.task, key: row.task.id, kind: "task", y });
      labels.push({ at: row.start, y: y + line / 2 });
      y += line + GAP;
    } else if (row.kind === "event-list") {
      row.items.forEach(({ item, writeStart }) => {
        boxes.push({ height: line, item, key: item.id, kind: "event", layout: "line", left: 0, width: 1, y });
        if (writeStart) labels.push({ at: item.start, y: y + line / 2 });
        if (now !== null && item.start <= now && now < item.end) nowY ??= y;
        y += line + LIST_GAP;
      });
      y += GAP - LIST_GAP;
    } else if (row.blocks.length === 1) {
      const [{ item }] = row.blocks;
      const minutes = (row.end - row.start) / MINUTE;
      const outside = item.drawn?.block?.kind === "outside-profile";
      const short = minutes < (outside ? 61 : 45);
      const height = short ? line : Math.min(Math.max(70 + ((minutes - 60) * 26) / 30, 66), 140) + 43 * (scale - 1);
      boxes.push({ height, item, key: item.id, kind: "event", layout: short ? "line" : "run", left: 0, width: 1, y });
      labels.push({ at: row.start, y: y + Math.min(19 * scale, height / 2) });
      if (now !== null && row.start <= now && now < row.end) nowY = y + ((now - row.start) / (row.end - row.start)) * height;
      y += height + GAP;
    } else {
      const shortest = Math.min(...row.blocks.map(({ item }) => item.end - item.start)) / HOUR;
      const hour = Math.min(Math.max(LINE / Math.max(shortest, 0.01), HOUR_BESIDE), HOUR_BESIDE * 2) * scale;
      const place = (at: number) => y + ((at - row.start) / HOUR) * hour;
      let bottom = place(row.end);
      for (const { item, step, steps, until } of row.blocks) {
        const height = Math.max(place(item.end) - place(item.start) - 2, line - 4);
        boxes.push({ height, item, key: item.id, kind: "event", layout: "column", left: step / steps, width: (until - step) / steps, y: place(item.start) });
        bottom = Math.max(bottom, place(item.start) + height);
      }
      labels.push({ at: row.start, y: y + 15 * scale });
      for (let at = new Date(row.start).setMinutes(60, 0, 0); at < row.end; at += HOUR) {
        if (place(at) - labels[labels.length - 1].y > text) labels.push({ at, y: place(at) });
      }
      if (now !== null && row.start <= now && now < row.end) nowY = place(now);
      y = bottom + GAP;
    }
  }
  if (now !== null && nowY === null && rows.length > 0) nowY = y - GAP / 2;
  // The red time stands where it is; one that it would cover goes.
  const kept = nowY === null ? labels : labels.filter((label) => Math.abs(label.y - nowY!) >= text);
  return { boxes, current: current ?? Math.max(0, y - GAP), freeAllDay, height: Math.max(0, y - GAP), labels: kept, now: nowY };
}
