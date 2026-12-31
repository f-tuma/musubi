import { Temporal } from "@js-temporal/polyfill";
import { retypeRecurrenceDates, zoneDateTurn, type Calendar, type Task } from "@musubi/types";
import { taskHomeCalendarID } from "../task-sharing";
import { dayAt, dayStart, type DayNumber } from "../view/days";

/**
 * A task has two dates. "I will do it" is when I plan to: `start`. "At the
 * latest" is when it has to be done: `due`. Only the second one can be missed.
 *
 * A Google list keeps a single day for a task. Musubi stores it as `due`, and
 * it means "I will do it". So a task at home in a Google list has no "at the
 * latest" to offer, and its time of day is a `start` on that same day, which
 * only Musubi keeps. This module is the only place that knows it: clients read
 * and write the dates of tasks through it.
 */
export type TaskDateKind = "doIt" | "latest";

/** A day, and the instant in it when the task has a time of day. */
export type TaskMoment = { day: DayNumber; at: number | null };
export type TaskDates = Record<TaskDateKind, TaskMoment | null>;

/** Who keeps the task: the provider of the calendar it belongs to, not of one that
 * only shows it. Undefined when the viewer does not see that calendar. */
export function taskProvider(task: Task, calendars: readonly Calendar[]): string | null | undefined {
  const home = taskHomeCalendarID(task);
  return calendars.find(calendar => calendar.id === home)?.provider;
}

/** The provider from `taskProvider`, and the zone of the person looking. */
export type TaskPlace = { provider: string | null | undefined; timeZone: string };

export type DatedTask = Pick<Task, "start" | "due" | "isAllDay"> & Partial<Pick<Task, "recurrence">>;
/** The fields that change together. A rule repeats these dates. */
export type TaskDatesPatch = { start: Date | null; due: Date | null; isAllDay: boolean; recurrence?: string };

/** Whether the lists of this provider keep one day for a task, so "at the latest" is not offered. */
export function keepsOneDay(provider: string | null | undefined): boolean {
  return provider === "google";
}

const DAY = 86_400_000, MINUTE = 60_000;

const utcDay = (day: DayNumber) => new Date(day * DAY);

/**
 * The last minute of a day, which stands for "that day" next to a date with a
 * time. Google is sent the UTC day of it, so there it may not leave that day.
 */
function lastMinute(day: DayNumber, { provider, timeZone }: TaskPlace): number {
  const end = dayStart(day + 1, timeZone) - MINUTE;
  return keepsOneDay(provider) ? Math.min(end, (day + 1) * DAY - MINUTE) : end;
}

/** Every zone's day ends a minute before a quarter of an hour. */
const isLastMinute = (value: Date) => value.getUTCMinutes() % 15 === 14;

export function taskDates(task: DatedTask, place: TaskPlace): TaskDates {
  const read = (value: Date | null | undefined, wholeDay?: (day: DayNumber) => number): TaskMoment | null => {
    if (!value) return null;
    const at = value.getTime();
    if (task.isAllDay) return { day: Math.floor(at / DAY), at: null };
    const day = dayAt(at, place.timeZone);
    return { day, at: at === wholeDay?.(day) ? null : at };
  };
  // A task that is not all-day has a time in one of its dates. So the other one
  // alone can stand for a day, and midnight by itself is a time.
  const due = read(task.due, task.start ? day => lastMinute(day, place) : undefined);
  const start = read(task.start, task.due && !isLastMinute(task.due) ? day => dayStart(day, place.timeZone) : undefined);
  if (!keepsOneDay(place.provider) || !due) return { doIt: start, latest: due };
  // Google moving its day makes the task all-day; the time of the old day stays behind.
  if (!start || (task.isAllDay && task.start!.getTime() % DAY !== 0)) return { doIt: due, latest: null };
  // The day beside a time, written by someone in another zone.
  const sameDayElsewhere = !task.isAllDay && isLastMinute(task.due!)
    && Math.abs(task.due!.getTime() - task.start!.getTime()) <= 26 * 60 * MINUTE;
  if (start.day === due.day || sameDayElsewhere) return { doIt: start, latest: null };
  if (start.day > due.day) return { doIt: due, latest: null };
  // Two days a person set before Google's day meant "I will do it". Both stay theirs.
  return { doIt: start, latest: due };
}

/** The same time of day on another day. */
export function onDay({ at }: TaskMoment, day: DayNumber, timeZone: string): TaskMoment {
  if (at === null) return { day, at };
  const time = Temporal.Instant.fromEpochMilliseconds(at).toZonedDateTimeISO(timeZone).toPlainTime();
  const date = new Temporal.PlainDate(1970, 1, 1).add({ days: day });
  return { day, at: date.toZonedDateTime({ timeZone, plainTime: time }).epochMilliseconds };
}

/**
 * The stored fields for new dates; a kind left out stays as it is. "At the
 * latest" cannot come before "I will do it" (RFC 5545 3.8.2.3), so it moves
 * along when the plan goes past it. Null when the task's extra dates cannot
 * turn between a day and a time in this zone: then nothing may be saved.
 */
export function withTaskDates(task: DatedTask, change: Partial<TaskDates>, place: TaskPlace): TaskDatesPatch | null {
  const { doIt, latest: wanted } = { ...taskDates(task, place), ...change };
  const instant = (moment: TaskMoment) => moment.at ?? lastMinute(moment.day, place);
  const passed = doIt && wanted && (doIt.day > wanted.day || (doIt.at !== null && doIt.at > instant(wanted)));
  const oneDay = keepsOneDay(place.provider) && doIt !== null && (passed || wanted === null);
  const latest = passed || oneDay ? { day: doIt!.day, at: null } : wanted;
  const timed = doIt?.at != null || latest?.at != null;
  const isAllDay = doIt || latest ? !timed : task.isAllDay;
  const patch: TaskDatesPatch = {
    start: oneDay && isAllDay ? null : doIt && (isAllDay ? utcDay(doIt.day) : new Date(doIt.at ?? dayStart(doIt.day, place.timeZone))),
    due: latest && (isAllDay ? utcDay(latest.day) : new Date(instant(latest))),
    isAllDay,
  };
  if (!task.recurrence || isAllDay === task.isAllDay) return patch;
  const recurrence = retypeRecurrenceDates(task.recurrence, zoneDateTurn(place.timeZone, isAllDay));
  return recurrence === null ? null : { ...patch, recurrence };
}

/**
 * The dates of a task that goes to a list of another provider, or is copied
 * there: they mean the same as on the screen before. `drops` names what the new
 * list has no place for, so the person is told before it is gone. A lone "at
 * the latest" becomes the one day of a Google list rather than no day.
 */
export function datesInList(
  task: DatedTask, from: TaskPlace, to: TaskPlace,
): { patch: TaskDatesPatch | null; drops: TaskDateKind | null } {
  const dates = taskDates(task, from);
  const drops = keepsOneDay(to.provider) && dates.latest ? "latest" : null;
  const moved = drops ? { doIt: dates.doIt ?? dates.latest, latest: null } : dates;
  return { patch: withTaskDates(task, moved, to), drops };
}

/** The day a task is listed under: when I will do it, else the last day for it. */
export function taskDay({ doIt, latest }: TaskDates): DayNumber | null {
  return (doIt ?? latest)?.day ?? null;
}

/** The moment "at the latest" passes, or null when there is none. */
export function latestEnd({ latest }: TaskDates, timeZone: string): number | null {
  return latest && (latest.at ?? dayStart(latest.day + 1, timeZone));
}

/** Past "at the latest". A task whose "I will do it" passed is only left over. */
export function isPastLatest(dates: TaskDates, now: number, timeZone: string): boolean {
  const end = latestEnd(dates, timeZone);
  return end !== null && end <= now;
}

/**
 * What "Move to today" saves: the day the task is listed under becomes today,
 * its time of day stays. Undo saves the fields the task had before. A repeating
 * task has no such move, because its dates belong to the whole rule.
 */
export function movedToDay(task: DatedTask, day: DayNumber, place: TaskPlace): TaskDatesPatch | null {
  if (task.recurrence) return null;
  const { doIt, latest } = taskDates(task, place);
  if (doIt) return withTaskDates(task, { doIt: onDay(doIt, day, place.timeZone) }, place);
  return latest && withTaskDates(task, { latest: onDay(latest, day, place.timeZone) }, place);
}

export type TaskPart = TaskDateKind | "time" | "length" | "steps" | "started";

const STORED: Record<string, readonly TaskPart[]> = {
  google: ["doIt"],
  microsoft: ["doIt", "latest", "started"],
};

/** Whether the provider keeps this part of a task. What it does not keep says "only in Musubi". */
export function providerKeeps(part: TaskPart, provider: string | null | undefined): boolean {
  return !provider || !(provider in STORED) || STORED[provider].includes(part);
}
