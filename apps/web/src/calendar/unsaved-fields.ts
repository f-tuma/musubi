import { hasKnownEventTime, type Event, type Settings } from "@musubi/types";
import { getEventDateLabel, getEventRangeLabel } from "./calendar-math";
import { withFields, type ShownField } from "@musubi/calendar/event-fields";
import type { TaskField, TaskProgress, TaskTime } from "@musubi/calendar/task-fields";
import { formatTaskDate } from "./task-format";

type Formats = Pick<Settings, "dateFormat" | "timeFormat">;

const EVENT_LABELS: Record<ShownField, string> = {
  color: "Colour", description: "Notes", location: "Location", time: "Time", title: "Title", url: "Link",
};

const TASK_LABELS: Record<TaskField, string> = {
  description: "Notes", priority: "Priority", progress: "Status", relatedTo: "Related task", time: "Time", title: "Title", url: "Link",
};

const STATUS_LABELS: Record<TaskProgress["status"], string> = {
  cancelled: "Cancelled", completed: "Completed", "in-process": "In progress", "needs-action": "Needs action",
};

export const eventFieldLabel = (name: string) => EVENT_LABELS[name as ShownField];
export const taskFieldLabel = (name: string) => TASK_LABELS[name as TaskField];

const isEmpty = (value: unknown) => value === null || value === undefined || value === "";

export function eventFieldText(event: Event, name: string, value: unknown, { timeFormat }: Formats): string | undefined {
  if (isEmpty(value)) return undefined;
  if (name !== "time") return String(value);
  const at = withFields(event, { time: value });
  const range = `${getEventDateLabel(at)}, ${getEventRangeLabel(at, timeFormat)}`;
  return hasKnownEventTime(at) && at.timeModel!.kind === "zoned" ? `${range} (${at.timeModel!.timeZone})` : range;
}

function timeText({ due, isAllDay, recurrence, start }: TaskTime, formats: Formats): string | undefined {
  const at = (value: string) => formatTaskDate(new Date(value), isAllDay, formats);
  const parts = [start && `Starts ${at(start)}`, due && `Due ${at(due)}`, recurrence && "Repeats"].filter(Boolean);
  return parts.length ? parts.join(" · ") : undefined;
}

export function taskFieldText(name: string, value: unknown, formats: Formats): string | undefined {
  if (isEmpty(value)) return undefined;
  if (name === "time") return timeText(value as TaskTime, formats);
  if (name === "progress") return STATUS_LABELS[(value as TaskProgress).status];
  if (name === "priority") return value === 0 ? undefined : String(value);
  return String(value);
}
