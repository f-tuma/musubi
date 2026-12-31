import type { Calendar, Event, Task } from "@musubi/types";
import { taskCalendarIDs, taskDisplayCalendar, taskHomeCalendarID, uniqueTasks } from "./task-sharing";
import { taskDates, taskProvider } from "./tasks/task-dates";
import { dayStart } from "./view/days";

/** Render-only calendar item. Never send this projection to an event endpoint. */
export type CalendarTask = Event & { calendarTask: Task };
export function isCalendarTask(event: Event): event is CalendarTask {
  return "calendarTask" in event;
}

/**
 * A time stands in the time grid, a day and every deadline in the all-day rail.
 * Render-only 30-minute footprints never become a stored task duration.
 * Musubi all-day ends are inclusive. Both markers open the same task.
 */
export function calendarTasks(tasks: readonly Task[], calendars: readonly Calendar[], options?: { consumerTimeZone: string }): CalendarTask[] {
  const timeZone = options?.consumerTimeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  return uniqueTasks(tasks).flatMap(task => {
    const calendar = taskDisplayCalendar(task, calendars);
    if (!calendar || task.status === "cancelled") return [];
    if ([task.start, task.due].some(date => date && !Number.isFinite(date.getTime()))) return [];
    const { doIt, latest } = taskDates(task, { provider: taskProvider(task, calendars), timeZone });
    const marker = (kind: "start" | "due", start: number, end: number, isAllDay: boolean): CalendarTask => ({
      id: `calendar-task:${task.id}:${kind}`, calendarTask: task,
      creatorID: task.creatorID, organizer: task.creatorID,
      title: task.title, color: calendar.color, start: new Date(start), end: new Date(end),
      calendars: taskCalendarIDs(task), originCalendarID: taskHomeCalendarID(task),
      isCanceled: false, isAllDay, hasAttendees: false,
      timeModel: isAllDay ? { kind: "all-day" } : undefined,
    });
    const onDay = (kind: "start" | "due", day: number) => marker(kind, day * 86_400_000, day * 86_400_000, true);
    const result: CalendarTask[] = [];
    if (doIt) result.push(doIt.at === null ? onDay("start", doIt.day)
      : marker("start", doIt.at, Math.min(doIt.at + 30 * 60_000, dayStart(doIt.day + 1, timeZone)), false));
    if (latest && !(doIt?.at === null && doIt.day === latest.day)) result.push(onDay("due", latest.day));
    return result;
  });
}
