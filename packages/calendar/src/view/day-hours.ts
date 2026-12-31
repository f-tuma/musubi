import { Temporal } from "@js-temporal/polyfill";
import { daySpan, type DayNumber, type Span } from "./days";

/** The hours a day or week view shows, as clock hours 0 to 24. What is before
 * `from` and after `to` is folded into one row each. */
export type OpenHours = { from: number; to: number };

/** The night around these hours folds when nothing happens in it. */
export const DAY_HOURS: OpenHours = { from: 7, to: 22 };

/**
 * The open hours shared by all shown days: the daytime, and the night up to the
 * first and last hour that something on any of the days needs. Hours are what the
 * clock shows in `timeZone`, so they hold on days of 23 and 25 hours too.
 */
export function openHours(
  timed: readonly Span[],
  view: { startDay: DayNumber; days: number },
  timeZone: string,
): OpenHours {
  let { from, to } = DAY_HOURS;
  const clock = (instant: number) => Temporal.Instant.fromEpochMilliseconds(instant).toZonedDateTimeISO(timeZone);
  for (let day = view.startDay; day < view.startDay + view.days; day++) {
    const span = daySpan(day, timeZone);
    for (const item of timed) {
      const start = Math.max(item.start, span.start), last = Math.min(Math.max(item.end, item.start + 1), span.end) - 1;
      if (last < start) continue;
      const first = clock(start), end = clock(last);
      from = Math.min(from, first.hour, end.hour);
      to = Math.max(to, first.hour + 1, end.hour + 1);
    }
  }
  return { from, to };
}
