import { isCalendarTask } from "@musubi/calendar";
import { busySpans, eventDays, freeTime, joinOutsideProfile, type DayNumber, type DayRange, type OverlapItem, type TimeSpan } from "@musubi/calendar/view";
import type { Event } from "@musubi/types";
import { dateAt, dayOf } from "./dates";
import type { Drawn, Viewer } from "./viewer";

/** A timed item as a view places it. The times are cut to the shown day only when it is laid out. */
export type TimedItem = OverlapItem & { drawn: Drawn };
/** An all-day item, and in the month every item. */
export type DayItem = DayRange & { id: string; calendarIndex: number; drawn: Drawn; isTask: boolean; startsAt?: number };

/** What the views read: everything loaded, whether it is shown or not. */
export type CalendarItems = Readonly<{
  events: readonly Event[];
  /** Whether the times without an event are really free. */
  known: boolean;
  tasks: readonly Event[];
}>;

const DAY = 86_400_000;
const ranges = new WeakMap<Event, DayRange>();

/** The days of an event. Each is worked out once: time zone arithmetic is slow on a phone. */
export function daysOf(event: Event, timeZone: string): DayRange {
  let range = ranges.get(event);
  if (!range) ranges.set(event, (range = eventDays(event, timeZone)));
  return range;
}

/** What may touch these days, cheaply. The exact days decide after it. */
function near(events: readonly Event[], startDay: DayNumber, days: number) {
  const from = dateAt(startDay - 1).getTime(), to = dateAt(startDay + days + 1).getTime();
  // An all-day event stands for its last day by the first instant of it.
  return events.filter(({ end, isAllDay, start }) => start.getTime() < to && end.getTime() + (isAllDay ? DAY : 0) >= from);
}

/** Everything drawn on `days` days from `startDay`: what has a time and what lies over whole days. */
export function drawnOn(items: CalendarItems, viewer: Viewer, startDay: DayNumber, days: number, now: number) {
  const allDay: DayItem[] = [], timed: TimedItem[] = [], tasks: TimedItem[] = [], outside: TimedItem[] = [];
  for (const event of near([...items.events, ...items.tasks], startDay, days)) {
    const range = daysOf(event, viewer.timeZone);
    if (range.startDay >= startDay + days || range.endDay <= startDay) continue;
    const drawn = viewer.draw(event, now);
    if (!drawn) continue;
    const calendarIndex = viewer.indexOf(event), id = event.id;
    if (event.isAllDay) {
      allDay.push({ ...range, calendarIndex, drawn, id, isTask: isCalendarTask(event) });
      continue;
    }
    const item = { calendarIndex, drawn, end: event.end.getTime(), id, start: event.start.getTime() };
    if (drawn.task) tasks.push(item);
    else if (drawn.block.kind === "outside-profile") outside.push(item);
    else timed.push(item);
  }
  // Two in a row outside the profile say no more than one.
  for (const { end, items: [first], start } of joinOutsideProfile(outside)) {
    timed.push({ ...first, drawn: { ...first.drawn, opens: first.drawn.event, event: { ...first.drawn.event, end: new Date(end) } } as Drawn, end, start });
  }
  return { allDay, tasks, timed };
}

/** How one day splits into free, busy and unknown time, with what is not shown too. */
export function timeOf(items: CalendarItems, viewer: Viewer, day: DayNumber): TimeSpan[] {
  const range = { end: dateAt(day + 1).getTime(), start: dateAt(day).getTime() };
  return freeTime(range, busySpans(near(items.events, day, 1), viewer.calendars.takesMyTime), items.known ? [range] : []);
}

/** The items of one day, cut to it. */
export const cutTo = <T extends OverlapItem>(items: readonly T[], day: DayNumber): T[] => {
  const from = dateAt(day).getTime(), to = dateAt(day + 1).getTime();
  return items.flatMap((item) =>
    item.start < to && (item.end > from || item.start >= from) ? [{ ...item, end: Math.min(item.end, to), start: Math.max(item.start, from) }] : []);
};

export const today = (now: number) => dayOf(new Date(now));
