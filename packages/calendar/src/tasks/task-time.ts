import type { Task } from "@musubi/types";
import { dayAt, dayStart, hourAt, type DayNumber, type Span } from "../view/days";
import type { TimeSpan } from "../view/free-time";
import { taskCalendarIDs } from "../task-sharing";
import type { TaskDates } from "./task-dates";

const MINUTE = 60_000;

/** Times in the calendar move by a quarter of an hour, which is also the shortest. */
export const TIME_STEP = 15;
/** What a task without a length gets when it is put into free time. */
export const DEFAULT_LENGTH = 30;
/** The lengths offered in "Find time", in minutes. */
export const OFFERED_LENGTHS = [30, 60, 120] as const;

/** The time a task takes in the calendar: only with a time and a length, and
 * until it is done. A task with a time alone is a mark there and takes none. */
export function reservedTime(task: Pick<Task, "status">, { doIt }: TaskDates, minutes: number | null | undefined): Span | null {
  if (!minutes || doIt?.at == null || task.status === "completed" || task.status === "cancelled") return null;
  return { start: doIt.at, end: doIt.at + minutes * MINUTE };
}

/** Whether a task's reserved time counts as the viewer's, by the same choice as events. */
export function takesMyTime(task: Task, calendars: ReadonlySet<string>): boolean {
  return taskCalendarIDs(task).some(id => calendars.has(id));
}

/** The next quarter of an hour, or the same instant when it is one. Every zone's
 * offset is in whole quarters, so the clock shows a quarter too. */
const nextStep = (instant: number) => Math.ceil(instant / (TIME_STEP * MINUTE)) * TIME_STEP * MINUTE;

/** Where a task lands when it is dropped into free time at `at`, or null when it
 * does not fit there. It moves back from the end rather than reach past it. */
export function placeInto(free: Span, minutes: number | null | undefined, at = free.start): Span | null {
  const length = (minutes || DEFAULT_LENGTH) * MINUTE, first = nextStep(free.start);
  const step = TIME_STEP * MINUTE, last = first + Math.floor((free.end - length - first) / step) * step;
  if (last < first) return null;
  const start = Math.min(Math.max(Math.round(at / step) * step, first), last);
  return { start, end: start + length };
}

/** The tasks that fit into free time, in the order given. Without a length a
 * task needs the default one. */
export function fitsInto<T>(tasks: readonly T[], free: Span, minutesOf: (task: T) => number | null | undefined): T[] {
  return tasks.filter(task => placeInto(free, minutesOf(task)) !== null);
}

export type TimeOffer = Span & {
  day: DayNumber;
  /** How long the free time is that it stands in, in minutes. */
  freeMinutes: number;
};

/** When "Find time" offers a time by itself. Any other can be picked by hand. */
export const OFFERED_HOURS = { from: 9, to: 20 };
const MOST_OFFERS = 4, MOST_ON_FIRST_DAY = 2;

/**
 * Times for a task of this length, the soonest first: up to two on the first
 * day and then one a day, each at the start of its free time. `time` comes from
 * `freeTime`, so a time whose events are not loaded is never offered. Nothing
 * is offered in the past or past `before`, the last moment for the task.
 */
export function offerTimes(
  time: readonly TimeSpan[],
  minutes: number,
  { now, timeZone, before = Infinity }: { now: number; timeZone: string; before?: number },
): TimeOffer[] {
  const offers: TimeOffer[] = [];
  for (const span of time) {
    if (span.kind !== "free" || span.end <= now) continue;
    for (let day = dayAt(Math.max(span.start, now), timeZone); offers.length < MOST_OFFERS && dayStart(day, timeZone) < span.end; day++) {
      const onDay = offers.filter(offer => offer.day === day).length;
      const free = { start: Math.max(span.start, now, hourOn(day, OFFERED_HOURS.from, timeZone)), end: Math.min(span.end, before, hourOn(day, OFFERED_HOURS.to, timeZone)) };
      const place = placeInto(free, minutes);
      if (!place || onDay >= (offers[0] && offers[0].day !== day ? 1 : MOST_ON_FIRST_DAY)) continue;
      offers.push({ ...place, day, freeMinutes: Math.floor((free.end - place.start) / MINUTE) });
    }
  }
  return offers;
}

/** The instant the clock shows this hour on a day, also when the clock changed in the night. */
function hourOn(day: DayNumber, hour: number, timeZone: string): number {
  const plain = dayStart(day, timeZone) + hour * 60 * MINUTE;
  return plain + (hour - hourAt(plain, timeZone)) * 60 * MINUTE;
}
