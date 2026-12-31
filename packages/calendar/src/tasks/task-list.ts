import type { Task } from "@musubi/types";
import { dayAt, type DayNumber } from "../view/days";
import { movedToDay, taskDates, taskDay, type TaskDates, type TaskDatesPatch, type TaskPlace } from "./task-dates";

/** A task with what the list needs to know about it. */
export type ListedTask<T extends Task = Task> = {
  task: T;
  dates: TaskDates;
  /** The day it is listed under, null without a date. */
  day: DayNumber | null;
  circle: TaskCircle;
  steps: T[];
  stepsDone: number;
};

/** The circle says only the state: empty waits, half full is started, full is done. */
export type TaskCircle = "waiting" | "started" | "done";

/** `left` is what stayed from the days before. It is not late, only not done. */
export type TaskGroup = "left" | "today" | "later" | "no-date";
export type TaskList<T extends Task = Task> = Record<TaskGroup | "done", ListedTask<T>[]>;

/** How many left-over tasks show before "35 more". */
export const LEFT_OVER_SHOWN = 5;

export type ListView = {
  now: number;
  timeZone: string;
  /** `taskProvider` with the viewer's calendars. */
  providerOf: (task: Task) => TaskPlace["provider"];
};

/**
 * The steps of each task, by the id of the task. A step is a task that names
 * another one in `relatedTo`; only a parent that is in the list takes it, so a
 * step whose parent I do not see is a task of its own. Steps have no order of
 * their own in the data: they keep the order they come in.
 */
export function taskSteps<T extends Task>(tasks: readonly T[]): Map<string, T[]> {
  const byID = new Map(tasks.map(task => [task.id, task]));
  const steps = new Map<string, T[]>();
  for (const task of tasks) {
    if (task.status === "cancelled" || !task.relatedTo || !byID.has(task.relatedTo) || inCircle(task, byID)) continue;
    const siblings = steps.get(task.relatedTo);
    if (siblings) siblings.push(task);
    else steps.set(task.relatedTo, [task]);
  }
  return steps;
}

/** Whether the parents lead back to the task, so that it would be in no list. */
function inCircle(task: Task, byID: ReadonlyMap<string, Task>): boolean {
  const seen = new Set<string>();
  for (let parent = byID.get(task.relatedTo!); parent?.relatedTo; parent = byID.get(parent.relatedTo)) {
    if (parent.id === task.id) return true;
    if (seen.has(parent.id)) return false;
    seen.add(parent.id);
  }
  return false;
}

export function taskCircle(task: Pick<Task, "status">, stepsDone = 0): TaskCircle {
  if (task.status === "completed") return "done";
  return task.status === "in-process" || stepsDone > 0 ? "started" : "waiting";
}

/** By the day, then the ones without a time, then the time; the more important
 * first (1 is the most, 0 is none), then by name. The same on every device. */
export function compareTasks(one: ListedTask, other: ListedTask): number {
  return (one.day ?? Infinity) - (other.day ?? Infinity) || timeOf(one) - timeOf(other)
    || (one.task.priority || 10) - (other.task.priority || 10)
    || one.task.title.localeCompare(other.task.title) || (one.task.id < other.task.id ? -1 : 1);
}

const timeOf = ({ dates: { doIt, latest } }: ListedTask) => (doIt ?? latest)?.at ?? -Infinity;

/**
 * Every task in the one group where it is listed. A finished task stays in its
 * place, crossed out, until the day ends; from the next day it is in `done`,
 * the last finished first. Cancelled tasks are there too.
 */
export function taskList<T extends Task>(tasks: readonly T[], { now, timeZone, providerOf }: ListView): TaskList<T> {
  const today = dayAt(now, timeZone), steps = taskSteps(tasks);
  const isStep = new Set([...steps.values()].flat().map(step => step.id));
  const list: TaskList<T> = { left: [], today: [], later: [], "no-date": [], done: [] };
  for (const task of tasks) {
    if (isStep.has(task.id)) continue;
    const dates = taskDates(task, { provider: providerOf(task), timeZone }), day = taskDay(dates);
    const own = steps.get(task.id) ?? [], stepsDone = own.filter(step => step.status === "completed").length;
    const closed = task.status === "cancelled"
      || (task.status === "completed" && (!task.completedAt || dayAt(task.completedAt.getTime(), timeZone) < today));
    const group = closed ? "done" : day === null ? "no-date" : day < today ? "left" : day === today ? "today" : "later";
    list[group].push({ task, dates, day, circle: taskCircle(task, stepsDone), steps: own, stepsDone });
  }
  for (const group of ["left", "today", "later", "no-date"] as const) list[group].sort(compareTasks);
  const finished = ({ task }: ListedTask) => task.completedAt?.getTime() ?? 0;
  list.done.sort((one, other) => finished(other) - finished(one) || compareTasks(one, other));
  return list;
}

/** What still waits in a group. The number beside it does not count finished tasks. */
export function openTasks<T extends Task>(group: readonly ListedTask<T>[]): ListedTask<T>[] {
  return group.filter(({ circle }) => circle !== "done");
}

/** One change of dates and the fields that take it back. */
export type TaskMove = { taskID: string; patch: TaskDatesPatch; undo: TaskDatesPatch };

/**
 * "Move to today" for what is left over: only the viewer's own tasks that they
 * may change. `isMine` answers both. A repeating task stays, its dates are the
 * dates of the whole rule.
 */
export function moveToToday(
  left: readonly ListedTask[],
  isMine: (task: Task) => boolean,
  { now, timeZone, providerOf }: ListView,
): TaskMove[] {
  return openTasks(left).flatMap(({ task }) => {
    const patch = isMine(task) ? movedToDay(task, dayAt(now, timeZone), { provider: providerOf(task), timeZone }) : null;
    return patch ? [{ taskID: task.id, patch, undo: { start: task.start ?? null, due: task.due ?? null, isAllDay: task.isAllDay } }] : [];
  });
}
