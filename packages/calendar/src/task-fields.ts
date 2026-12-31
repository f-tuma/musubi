import { taskHomeCalendarID } from "./task-sharing";
import type { Document, Fields } from "./fields";
import { estimatedMinutes, type Task, type TaskContentPatch, type TaskCreate, type TaskUpdate } from "@musubi/types";

const CONTENT = ["title", "description", "priority", "relatedTo", "estimatedDuration", "url"] as const;
type ContentField = (typeof CONTENT)[number];
export type TaskField = ContentField | "progress" | "time";

/** A status decides about the other two, so they conflict together. */
export type TaskProgress = Readonly<{ completedAt: string | null; percentComplete: number; status: Task["status"] }>;

export const TASK_FIELD_LABELS: Record<TaskField, string> = {
  description: "Notes", estimatedDuration: "Duration", priority: "Priority", progress: "Status", relatedTo: "Related task", time: "Time", title: "Title", url: "Link",
};

export const TASK_STATUS_LABELS: Record<Task["status"], string> = {
  cancelled: "Cancelled", completed: "Completed", "in-process": "In progress", "needs-action": "Needs action",
};

/** A task's length in words, such as "1 h 30 min". */
export function taskDurationText(value: string): string {
  const minutes = estimatedMinutes(value) ?? 0, hours = Math.floor(minutes / 60);
  return [hours && `${hours} h`, minutes % 60 && `${minutes % 60} min`].filter(Boolean).join(" ");
}

/** What choosing a status does to the task. */
export function taskProgress(task: Task, status: Task["status"]) {
  if (status === "completed") return { completedAt: task.completedAt ?? new Date(), percentComplete: 100, status };
  return { completedAt: null, percentComplete: task.status === "completed" ? 0 : task.percentComplete, status };
}

/** A rule repeats these dates, and all-day changes what they mean. */
export type TaskTime = Readonly<{ due: string | null; isAllDay: boolean; recurrence: string | null; start: string | null }>;

type TaskContent = Pick<Task, ContentField | keyof TaskProgress | keyof TaskTime>;

function progressOf({ completedAt, percentComplete, status }: TaskContent): TaskProgress {
  return { completedAt: completedAt?.toISOString() ?? null, percentComplete, status };
}

function timeOf({ due, isAllDay, recurrence, start }: TaskContent): TaskTime {
  return { due: due?.toISOString() ?? null, isAllDay, recurrence: recurrence ?? null, start: start?.toISOString() ?? null };
}

/** JSON values only: the machine compares them. */
function taskFields(task: TaskContent): Fields {
  const content = CONTENT.map((field) => [field, task[field] ?? null] as const);
  return { ...Object.fromEntries(content), progress: progressOf(task), time: timeOf(task) };
}

export function taskDocument(task: TaskContent, rev: number): Document {
  return { fields: taskFields(task), rev };
}

const date = (value: string | null) => (value === null ? null : new Date(value));

/** The fields of a document as the server takes them. */
export function contentPatch(fields: Fields): TaskContentPatch {
  const { progress, time, ...content } = fields as Fields & { progress?: TaskProgress; time?: TaskTime };
  return {
    ...content,
    ...(progress && { ...progress, completedAt: date(progress.completedAt) }),
    ...(time && { ...time, due: date(time.due), start: date(time.start) }),
  };
}

export function withFields(task: Task, fields: Fields): Task {
  return { ...task, ...contentPatch(fields) };
}

const same = (one: unknown, other: unknown) => JSON.stringify(one) === JSON.stringify(other);

/** What the person changed, compared with the task they had in front of them. */
export function changedFields(seen: Task, edited: TaskUpdate): Fields {
  const before = taskFields(seen);
  // A reopened task starts again, as it does on the server.
  const reopened = seen.status === "completed" && edited.status !== "completed" && edited.percentComplete === 100;
  // An editor that does not show the length says nothing about it.
  const { estimatedDuration = seen.estimatedDuration } = edited;
  const after = taskFields({ ...edited, estimatedDuration, ...(reopened && { percentComplete: 0 }) });
  return Object.fromEntries(Object.entries(after).filter(([field, value]) => !same(value, before[field])));
}

/** Do both copies hold the same values in these fields? */
export function agreeOn(one: Task, other: Task, fields: Fields) {
  const [first, second] = [taskFields(one), taskFields(other)];
  return Object.keys(fields).every((field) => same(first[field], second[field]));
}

/** The request that makes a task with this content. */
export function taskCreation(task: Task): TaskCreate {
  return { ...task, calendarID: taskHomeCalendarID(task) ?? task.calendarID };
}
