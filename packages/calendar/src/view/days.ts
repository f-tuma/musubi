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

/** The day an instant falls on for a person in `timeZone`. */
export function dayAt(instant: number, timeZone: string): DayNumber {
  const date = Temporal.Instant.fromEpochMilliseconds(instant).toZonedDateTimeISO(timeZone);
  return Date.UTC(date.year, date.month - 1, date.day) / DAY;
}

/** The first instant of a day, which is not 00:00 where the clock skips midnight. */
export function dayStart(day: DayNumber, timeZone: string): number {
  return EPOCH.add({ days: day }).toZonedDateTime(timeZone).epochMilliseconds;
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
