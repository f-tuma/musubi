import type { Fields, Op, State } from "@musubi/optimistic";
import { EVENT_FIELD_LABELS, withFields, type ShownField } from "@musubi/calendar/event-fields";
import { TASK_FIELD_LABELS, TASK_STATUS_LABELS, type TaskField, type TaskProgress, type TaskTime } from "@musubi/calendar/task-fields";
import { hasKnownEventTime, type Event } from "@musubi/types";
import { useStore } from "zustand";
import { useServer } from "@/contexts/ServerContext";
import { formatDateMedium, formatTime, type DateFormat, type TimeFormat } from "@/lib/datetimeFormat";
import { maskedEmail } from "@/lib/maskedEmail";
import { userFacingError } from "@/lib/network";
import { formatTaskDate, taskPriorityLabel } from "@/lib/taskPresentation";
import { useApi } from "@/services/api";
import { changeCount, reasonOf, unsavedChanges, type Item } from "@/services/changes";
import { eventChanges, recreateEvent } from "@/services/eventChanges";
import { taskCollectionScope } from "@/services/taskCollection";
import { recreateTask, taskChanges } from "@/services/taskChanges";
import { useSettingsStore } from "@/store/useSettingsStore";

type Formats = Readonly<{ dateFormat: DateFormat; timeFormat: TimeFormat }>;
type FieldText = Readonly<{ label: string; mine: string; name: string; theirs?: string }>;
type Choice = Readonly<{ act: () => Promise<unknown> | void; label: string }>;

/** A change that the server did not take, as the person decides about it. */
export type UnsavedEntry = Readonly<{
  /** Leaves what is saved as it is. */
  drop: Choice;
  fields: readonly FieldText[];
  key: string;
  /** Saves the person's change after all. */
  keep: Choice;
  reason: string;
  since: number;
  /** Names the item; a deletion says that it is one. */
  title: string;
  /** What did not happen, as one sentence. */
  notice: string;
}>;

const isEmpty = (value: unknown) => value === null || value === undefined || value === "";

function eventText(event: Event, name: string, value: unknown, { dateFormat, timeFormat }: Formats) {
  if (isEmpty(value)) return undefined;
  if (name !== "time") return String(value);
  const at = withFields(event, { time: value } as Fields);
  // The end of an all-day event is the midnight after its last day.
  const last = at.isAllDay ? new Date(at.end.getTime() - 1) : at.end;
  const [from, to] = [formatDateMedium(at.start, dateFormat), formatDateMedium(last, dateFormat)];
  if (at.isAllDay) return from === to ? from : `${from} – ${to}`;
  const range = `${from}, ${formatTime(at.start, timeFormat)} – ${from === to ? "" : `${to}, `}${formatTime(at.end, timeFormat)}`;
  return hasKnownEventTime(at) && at.timeModel!.kind === "zoned" ? `${range} (${at.timeModel!.timeZone})` : range;
}

function taskText(name: string, value: unknown, { dateFormat, timeFormat }: Formats) {
  if (isEmpty(value)) return undefined;
  if (name === "progress") return TASK_STATUS_LABELS[(value as TaskProgress).status];
  if (name === "priority") return value === 0 ? undefined : taskPriorityLabel(value as number);
  if (name !== "time") return String(value);
  const { due, isAllDay, recurrence, start } = value as TaskTime;
  const at = (date: string) => formatTaskDate(new Date(date), isAllDay, dateFormat, timeFormat);
  return [start && `Starts ${at(start)}`, due && `Due ${at(due)}`, recurrence && "Repeats"].filter(Boolean).join(" · ") || undefined;
}

function fieldsOf(op: Op, state: State, label: (name: string) => string, text: (name: string, value: unknown) => string | undefined): FieldText[] {
  const theirs = op.state === "conflict" ? state.documents[op.entity]?.fields : undefined;
  return Object.entries(op.patch ?? {})
    // What was left out of something new says nothing, nor does its calendar's colour.
    .filter(([name, value]) => !op.creates || (name !== "color" && text(name, value) !== undefined))
    .map(([name, value]) => ({
      label: label(name),
      mine: text(name, value) ?? "Empty",
      name,
      ...(theirs && { theirs: text(name, theirs[name]) ?? "Empty" }),
    }));
}

type Changes = Readonly<Record<"dismiss" | "insist" | "retry", (op: Op) => unknown>> & Readonly<{ name: "event" | "task" }>;

function entryOf(changes: Changes, item: Item, op: Op, fields: FieldText[], recreate: () => Promise<unknown>): UnsavedEntry {
  const dismiss = () => { changes.dismiss(op); };
  const conflict = op.state === "conflict";
  let keep: Choice = { act: () => { changes.retry(op); }, label: op.patch ? "Try again" : "Delete again" };
  if (conflict) keep = { act: () => { changes.insist(op); }, label: op.patch ? "Use mine" : "Delete anyway" };
  if (op.state === "gone") keep = { act: () => recreate().then(dismiss), label: "Create it again" };
  let drop = conflict ? "Keep theirs" : "Discard";
  if (!op.patch) drop = `Keep ${changes.name}`;
  const reason = reasonOf(op);
  return {
    drop: { act: dismiss, label: drop },
    fields, title: op.patch ? item.title : `Delete “${item.title}”`, keep, key: `${changes.name}:${op.id}`,
    notice: `“${item.title}” was not ${op.patch ? "saved" : "deleted"}. ${reason}`, reason, since: op.since,
  };
}

/** One sentence for everything that is not saved, or nothing. */
function noticeOf(entries: readonly UnsavedEntry[], waiting: number) {
  if (entries.length === 1) return entries[0].notice;
  if (entries.length) return `${changeCount(entries.length)} were not saved.`;
  return waiting ? `Waiting for the server. ${changeCount(waiting)} not saved yet.` : undefined;
}

/** What the person changed and the server does not have, events and tasks alike. */
export function useUnsavedChanges() {
  const api = useApi();
  const { apiUrl, authClient } = useServer();
  const userId = authClient.useSession().data?.user.id;
  const formats = useSettingsStore();
  const { state: events } = useStore(eventChanges.store);
  const { state: tasks } = useStore(taskChanges.store);
  const context = { api, scope: taskCollectionScope(apiUrl, userId) };

  const entries = [
    ...eventChanges.failed(events).map((change) => entryOf(eventChanges, change.item, change.op,
      fieldsOf(change.op, events, (name) => EVENT_FIELD_LABELS[name as ShownField], (name, value) => eventText(change.item, name, value, formats)),
      () => recreateEvent(change, api))),
    ...taskChanges.failed(tasks).map((change) => entryOf(taskChanges, change.item, change.op,
      fieldsOf(change.op, tasks, (name) => TASK_FIELD_LABELS[name as TaskField], (name, value) => taskText(name, value, formats)),
      () => recreateTask(change, userId ?? "", context))),
  ].sort((one, other) => one.since - other.since);

  return { entries, notice: noticeOf(entries, eventChanges.waiting(events) + taskChanges.waiting(tasks)) };
}

/**
 * For the page without anybody signed in: that changes are kept, and for whom.
 * Neither what they are nor the whole address, since somebody else may be looking.
 */
export function useKeptChanges() {
  useStore(eventChanges.store);
  useStore(taskChanges.store);
  const { count, email } = unsavedChanges();
  return count && email ? `${changeCount(count)} ${count === 1 ? "is" : "are"} waiting for ${maskedEmail(email)} to sign in.` : undefined;
}

export const unsavedErrorText = (error: unknown) => userFacingError(error, "It could not be created. Try again.");
