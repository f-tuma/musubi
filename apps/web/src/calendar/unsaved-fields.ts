import { hasKnownEventTime, type Event, type Settings } from "@musubi/types";
import { getEventDateLabel, getEventRangeLabel } from "./calendar-math";
import { EVENT_FIELD_LABELS, withFields, type ShownField } from "@musubi/calendar/event-fields";
import { TASK_FIELD_LABELS, TASK_STATUS_LABELS, taskDurationText, type TaskField, type TaskProgress, type TaskTime } from "@musubi/calendar/task-fields";
import { formatTaskDate } from "./task-format";

type Formats = Pick<Settings, "dateFormat" | "timeFormat">;

export const eventFieldLabel = (name: string) => EVENT_FIELD_LABELS[name as ShownField];
export const taskFieldLabel = (name: string) => TASK_FIELD_LABELS[name as TaskField];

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
  if (name === "estimatedDuration") return taskDurationText(value as string);
  if (name === "progress") return TASK_STATUS_LABELS[(value as TaskProgress).status];
  if (name === "priority") return value === 0 ? undefined : String(value);
  return String(value);
}
