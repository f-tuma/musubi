import type { Fields, Op, State } from "@musubi/optimistic";
import { EVENT_FIELD_LABELS, withFields, type ShownField } from "@musubi/calendar/event-fields";
import { TASK_FIELD_LABELS, TASK_STATUS_LABELS, taskDurationText, type TaskField, type TaskProgress, type TaskTime } from "@musubi/calendar/task-fields";
import { eventEditable, taskCapabilities } from "@musubi/calendar";
import { useStore } from "zustand";
import { hasKnownEventTime, type Event, type Task } from "@musubi/types";
import { useState } from "react";
import { showToast } from "@/components/ui/Toast";
import { useServer } from "@/contexts/ServerContext";
import { confirm } from "@/lib/confirm";
import { formatDateMedium, formatTime, type DateFormat, type TimeFormat } from "@/lib/datetimeFormat";
import { maskedEmail } from "@/lib/maskedEmail";
import { userFacingError } from "@/lib/network";
import { reminderLabel } from "@/lib/reminderLabel";
import { formatTaskDate, taskPriorityLabel } from "@/lib/taskPresentation";
import { useApi } from "@/services/api";
import { blockedChanges, changeCount, discardBlocked, discardKept, isFromAnotherVersion, isReminderOnly, keptChanges, reasonOf, resumeChanges, type Blocked, type Failed, type Item } from "@/services/changes";
import { eventChanges, recreateEvent, shownEvents } from "@/services/eventChanges";
import { reminderOf } from "@/services/storedChanges";
import { refreshTasks, taskCollectionScope } from "@/services/taskCollection";
import { recreateTask, taskChanges } from "@/services/taskChanges";
import { useCalendarsStore } from "@/store/useCalendarsStore";
import { useEditComposerStore, useUnsavedTaskStore, type UnsavedField } from "@/store/useEventDetailStore";
import { useSettingsStore } from "@/store/useSettingsStore";
import { useTasksStore } from "@/store/useTasksStore";

type Formats = Readonly<{ dateFormat: DateFormat; timeFormat: TimeFormat }>;
export type Choice = Readonly<{
  act: () => Promise<unknown> | void;
  label: string;
  /** Shows the item itself, so what covers it has to close. */
  opens?: true;
}>;

/** A change that the server did not take, as the person decides about it. */
export type UnsavedEntry = Readonly<{
  /** Leaves what is saved as it is. */
  drop: Choice;
  fields: readonly UnsavedField[];
  key: string;
  /** Saves the person's change after all; nothing when there is no more to do for it. */
  keep?: Choice;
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
  if (name === "estimatedDuration") return taskDurationText(value as string);
  if (name === "progress") return TASK_STATUS_LABELS[(value as TaskProgress).status];
  if (name === "priority") return value === 0 ? undefined : taskPriorityLabel(value as number);
  if (name !== "time") return String(value);
  const { due, isAllDay, recurrence, start } = value as TaskTime;
  const at = (date: string) => formatTaskDate(new Date(date), isAllDay, dateFormat, timeFormat);
  return [start && `Starts ${at(start)}`, due && `Due ${at(due)}`, recurrence && "Repeats"].filter(Boolean).join(" · ") || undefined;
}

function fieldsOf(op: Op, state: State, label: (name: string) => string, text: (name: string, value: unknown) => string | undefined): UnsavedField[] {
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

/** The reminder that is set only if this change is saved. */
function reminderField({ item, op }: Failed<Event>): UnsavedField[] {
  const rule = reminderOf(op);
  if (rule === undefined) return [];
  const { isAllDay } = withFields(item, op.patch ?? {});
  return [{ label: "Reminder", mine: rule ? reminderLabel(rule, isAllDay ? "allDay" : "timed") : "As in its calendar", name: "reminder" }];
}

type Changes = Readonly<Record<"dismiss" | "insist" | "retry", (op: Op) => unknown>> & Readonly<{ name: "event" | "task" }>;

function entryOf(changes: Changes, item: Item, op: Op, fields: UnsavedField[], recreate: () => Promise<unknown>, enter?: () => void): UnsavedEntry {
  const dismiss = () => { changes.dismiss(op); };
  const conflict = op.state === "conflict";
  let keep: Choice | undefined = { act: () => { changes.retry(op); }, label: op.patch ? "Try again" : "Delete again" };
  if (conflict) keep = { act: () => { changes.insist(op); }, label: op.patch ? "Use mine" : "Delete anyway" };
  // The values are to be read as the version that made them did, so this one cannot send them for its own:
  // the editor opens with them, and what the person saves there is this version's. A new item is entered whole,
  // and a deletion or a reminder has no such values.
  if (op.state === "refused" && op.patch && !isReminderOnly(op) && isFromAnotherVersion(op)) {
    if (op.creates) keep = { act: () => recreate().then(dismiss), label: "Create it again" };
    else keep = enter && { act: enter, label: "Enter it again", opens: true };
  }
  // A reminder alone is no reason to bring back what somebody deleted.
  if (op.state === "gone") keep = isReminderOnly(op) ? undefined : { act: () => recreate().then(dismiss), label: "Create it again" };
  let drop = conflict ? "Keep theirs" : "Discard";
  if (!op.patch) drop = `Keep ${changes.name}`;
  const reason = reasonOf(op);
  const quoted = `“${item.title}”`;
  const isReminder = isReminderOnly(op);
  let title = op.patch ? item.title : `Delete ${quoted}`;
  if (isReminder) title = `Reminder of ${quoted}`;
  return {
    drop: { act: dismiss, label: drop },
    fields, title, keep, key: `${changes.name}:${op.id}`,
    notice: `${isReminder ? "The reminder of " : ""}${quoted} ${op.creates ? "is not saved" : `was not ${op.patch ? "saved" : "deleted"}`}. ${reason}`, reason, since: op.since,
  };
}

/** One sentence for everything that is not saved, or nothing. */
function noticeOf(entries: readonly UnsavedEntry[], waiting: number) {
  if (entries.length === 1) return entries[0].notice;
  if (entries.length) return `${changeCount(entries.length)} were not saved.`;
  return waiting ? `Waiting for the server. ${changeCount(waiting)} not saved yet.` : undefined;
}

/** Why this phone does not use the changes that it stored, in words for the person. */
function blockedNotice(blocked: Blocked) {
  if (blocked === "backup") {
    const { count } = blockedChanges();
    return `${changeCount(count ?? 0)} from a backup ${count === 1 ? "was" : "were"} not taken over. Discard ${count === 1 ? "it" : "them"} to make new ones.`;
  }
  if (blocked === "newer") return "A newer version of the app stored changes here. Update the app to send them.";
  if (blocked === "unreadable") return "The unsent changes on this phone are damaged and cannot be sent. Discard them to make new ones.";
  return "This phone cannot read its unsent changes now, so nothing new can be changed.";
}

const maskedList = (emails: readonly string[]) => (emails.length ? ` of ${emails.map(maskedEmail).join(" and ")}` : "");

function askToDiscard(message: string, discard: () => void) {
  confirm({ confirmLabel: "Discard", message, title: "Discard unsent changes?" }, () => {
    try {
      discard();
    } catch (error) {
      console.error("Unsent changes could not be discarded:", error);
      showToast({ message: "This phone could not discard the changes. Try again." });
    }
  });
}

/** One question for everything that is not in use, however much it is. */
function discardUnused() {
  const { count, emails } = blockedChanges();
  const what = count === null ? "All unsent changes in the file" : `${changeCount(count)}${maskedList(emails)}`;
  askToDiscard(`${what} will be deleted from this phone. What the server has stays as it is.`, discardBlocked);
}

/** What the person changed and the server does not have, events and tasks alike. */
export function useUnsavedChanges() {
  const api = useApi();
  const { apiUrl, authClient } = useServer();
  const userId = authClient.useSession().data?.user.id;
  const formats = useSettingsStore();
  const { blocked: eventsBlocked, state: events } = useStore(eventChanges.store);
  const { blocked: tasksBlocked, state: tasks } = useStore(taskChanges.store);
  const blocked = eventsBlocked ?? tasksBlocked;
  const context = { api, scope: taskCollectionScope(apiUrl, userId) };

  const { calendars } = useStore(useCalendarsStore);
  const { tasks: savedTasks } = useStore(useTasksStore);

  const eventEntry = (change: Failed<Event>) => {
    const { item, op } = change;
    const text = (name: string, value: unknown) => eventText(item, name, value, formats);
    const fields = [...fieldsOf(op, events, (name) => EVENT_FIELD_LABELS[name as ShownField], text), ...reminderField(change)];
    const enter = () => useEditComposerStore.getState().open(shownEvents().find(({ id }) => id === item.id) ?? item, { fields, op });
    return entryOf(eventChanges, item, op, fields, () => recreateEvent(change, api), eventEditable(item, calendars, userId) ? enter : undefined);
  };
  const taskEntry = (change: Failed<Task>) => {
    const { item, op } = change;
    const fields = fieldsOf(op, tasks, (name) => TASK_FIELD_LABELS[name as TaskField], (name, value) => taskText(name, value, formats));
    const editable = savedTasks.some(({ id }) => id === item.id) && taskCapabilities(item, calendars).edit;
    return entryOf(taskChanges, item, op, fields, () => recreateTask(change, userId ?? "", context),
      editable ? () => useUnsavedTaskStore.getState().open({ fields, op }) : undefined);
  };
  const entries = [
    ...eventChanges.failed(events).map(eventEntry),
    ...taskChanges.failed(tasks).map(taskEntry),
  ].sort((one, other) => one.since - other.since);

  async function tryNow() {
    if (!resumeChanges()) showToast({ message: "This phone still cannot store or read changes." });
    // Changes from before a restart go only after the phone knows what the server has.
    const { refreshEventData } = await import("@/hooks/useRefreshData");
    await Promise.allSettled([refreshEventData(api, { full: true, providerSync: false }), refreshTasks(context.scope, api)]);
  }

  return {
    /** Set when the stored changes themselves are the trouble; their decision comes first. */
    discard: blocked && blocked !== "unavailable" ? discardUnused : undefined,
    entries,
    notice: blocked ? blockedNotice(blocked) : noticeOf(entries, eventChanges.waiting(events).length + taskChanges.waiting(tasks).length),
    tryNow,
  };
}

/**
 * For the page without anybody signed in: that changes are kept, and for whom.
 * Neither what they are nor the whole address, since somebody else may be looking.
 */
export function useKeptChanges() {
  useStore(eventChanges.store);
  useStore(taskChanges.store);
  const [, setDiscarded] = useState(0);
  return keptChanges().map(({ count, email, owner }) => ({
    discard: () => askToDiscard(
      `${changeCount(count)} of ${maskedEmail(email)} will be deleted from this phone and never sent.`,
      () => { discardKept(owner); setDiscarded((times) => times + 1); },
    ),
    owner,
    text: `${changeCount(count)} ${count === 1 ? "is" : "are"} waiting for ${maskedEmail(email)} to sign in.`,
  }));
}

export const unsavedErrorText = (error: unknown) => userFacingError(error, "It could not be created. Try again.");
