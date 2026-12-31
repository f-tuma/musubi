import { Temporal } from "@js-temporal/polyfill";

/** A calendar day as a whole number of days since 1970-01-01. Days add and
 * compare as numbers; a zone is needed only to go to or from an instant. */
export type DayNumber = number;

/** Two instants in epoch milliseconds, `end` exclusive. */
export type Span = { start: number; end: number };

/** Whole days, `endDay` exclusive. */
export type DayRange = { startDay: DayNumber; endDay: DayNumber };

const DAY = 86_400_000;
const EPOCH = new Temporal.PlainDate(1970, 1, 1);

/** Offsets at the UTC midnights already asked for. A Temporal object per event
 * is too slow for a phone, and a list of events shares its days. */
const midnightOffsets = new Map<string, Map<DayNumber, number>>();

const temporalOffset = (instant: number, timeZone: string) =>
  Temporal.Instant.fromEpochMilliseconds(instant).toZonedDateTimeISO(timeZone).offsetNanoseconds / 1e6;

function midnightOffset(day: DayNumber, timeZone: string): number {
  let offsets = midnightOffsets.get(timeZone);
  if (!offsets) midnightOffsets.set(timeZone, offsets = new Map());
  let offset = offsets.get(day);
  if (offset === undefined) offsets.set(day, offset = temporalOffset(day * DAY, timeZone));
  return offset;
}

/** What the zone's clock adds to UTC, in milliseconds. Only a day in which the
 * clock changes needs a question of its own. */
function offsetAt(instant: number, timeZone: string): number {
  const day = Math.floor(instant / DAY), offset = midnightOffset(day, timeZone);
  return offset === midnightOffset(day + 1, timeZone) ? offset : temporalOffset(instant, timeZone);
}

/** The day an instant falls on for a person in `timeZone`. */
export function dayAt(instant: number, timeZone: string): DayNumber {
  return Math.floor((instant + offsetAt(instant, timeZone)) / DAY);
}

/** The hour the clock shows at an instant, 0 to 23. */
export function hourAt(instant: number, timeZone: string): number {
  const wall = instant + offsetAt(instant, timeZone);
  return Math.floor((wall - Math.floor(wall / DAY) * DAY) / 3_600_000);
}

/** The first instant of a day, which is not 00:00 where the clock skips midnight. */
export function dayStart(day: DayNumber, timeZone: string): number {
  const offset = midnightOffset(day, timeZone);
  return offset === midnightOffset(day - 1, timeZone) && offset === midnightOffset(day + 1, timeZone)
    ? day * DAY - offset
    : EPOCH.add({ days: day }).toZonedDateTime(timeZone).epochMilliseconds;
}

/** A day from start to start of the next: 23, 24 or 25 hours, or what the zone does. */
export function daySpan(day: DayNumber, timeZone: string): Span {
  return { start: dayStart(day, timeZone), end: dayStart(day + 1, timeZone) };
}

/**
 * The days an event covers. Musubi stores an all-day event as UTC midnights
 * with the last day included; everything here uses the day after it. A timed
 * event covers each day it touches in `timeZone`, and ending at midnight does
 * not touch the next one.
 */
export function eventDays(
  event: { start: Date; end: Date; isAllDay?: boolean },
  timeZone: string,
): DayRange {
  const start = event.start.getTime(), end = event.end.getTime();
  const startDay = event.isAllDay ? Math.floor(start / DAY) : dayAt(start, timeZone);
  const lastDay = event.isAllDay ? Math.floor(end / DAY) : dayAt(Math.max(start, end - 1), timeZone);
  return { startDay, endDay: Math.max(startDay, lastDay) + 1 };
}
