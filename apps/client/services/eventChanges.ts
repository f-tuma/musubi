import { eventDocument, eventWrite, isShownWhenNew, isUnchanged, movedEvent, shownPatch, timeEditOf, withFields } from "@musubi/calendar/event-fields";
import type { Op } from "@musubi/optimistic";
import { eventRemovedWhole } from "@musubi/calendar";
import { editedEvent, EventMutationError, EventSchema, hasKnownEventTime, sameRule, type Event, type EventWriteRequest, type ReminderRule } from "@musubi/types";
import { useMemo } from "react";
import { useStore } from "zustand";
import { showToast } from "@/components/ui/Toast";
import { statusOf } from "@/lib/network";
import type { useApi } from "@/services/api";
import { useCalendarsStore } from "@/store/useCalendarsStore";
import { confirmedEvents } from "@/store/unconfirmedEvents";
import { useEventsStore } from "@/store/useEventsStore";
import { uuidv7 } from "uuidv7";
import { effectiveReminderRule, inheritedReminderRule, reminderRules, setEventReminderRule } from "./notifications";
import { createChanges, type Accepted, type Attempt, type Failed, type Sent, type Verdict } from "./changes";
import { isSameReminder, reminderOf, type Reminder } from "./storedChanges";

type Api = ReturnType<typeof useApi>;

/** The new event was saved by an earlier attempt, and has changed or gone since. */
const CREATED_BEFORE = ["event-create-changed", "event-create-no-longer-active"];

/** The server lists deleted events for 30 days. */
const TOMBSTONES_MS = 29 * 86_400_000;

const savedEvent = (id: string) => confirmedEvents(useEventsStore.getState().events).find((event) => event.id === id);

/** The person's unconfirmed changes to events. */
export const eventChanges = createChanges<Event, Api>({
  attempt,
  document: eventDocument,
  duplicate: "event-mutation-duplicate",
  async find({ id }, api) {
    // The one read that also asks the servers of shared calendars.
    const { refreshEventData } = await import("@/hooks/useRefreshData");
    await refreshEventData(api, { full: true, providerSync: false });
    return savedEvent(id);
  },
  async missing({ id }, api, now) {
    const { deletedIds } = await api.getEvents(new Date(now.getTime() - TOMBSTONES_MS));
    return deletedIds.includes(id) ? "It was deleted on the server." : "The server does not have it.";
  },
  name: "event",
  parse: (value) => EventSchema.parse(value),
  saved: savedEvent,
  setReminder: (event, rule) => setEventReminderRule(event, rule),
  tell: (message) => showToast({ message }),
  withFields,
});

function attempt(event: Event, op: Op, sent: Sent, api: Api): Attempt {
  const store = useEventsStore.getState();

  /** The store has taken the answer in, unless it knows something newer. */
  function accepted(): Accepted {
    const saved = savedEvent(event.id);
    const rev = Math.max(saved?.revision ?? 0, op.baseRev + (saved ? 0 : 1));
    return { document: saved ? eventDocument(saved, rev) : { fields: null, rev }, rev, type: "accepted" };
  }

  async function save() {
    if (!op.patch) await store.removeEvent({ ...event, revision: op.baseRev }, api, undefined, sent);
    else if (op.creates) await store.addEvent(withFields(event, op.patch), api, sent);
    else await store.updateEvent(eventWrite(event, op.was, op.patch, op.baseRev), api, sent);
    return accepted();
  }

  async function read(error: unknown): Promise<Verdict | undefined> {
    if (!op.patch && statusOf(error) === 404) {
      // Deleted already, perhaps by an earlier attempt of this change.
      await store.localRemoveEvent({ ...event, revision: op.baseRev });
      return { answer: accepted() };
    }
    if (!(error instanceof EventMutationError)) return undefined;
    if (op.creates && CREATED_BEFORE.includes(error.code!)) return { answer: accepted() };
    const current = error.current?.id === event.id ? error.current : undefined;
    const document = current && eventDocument(current, current.revision ?? op.baseRev);
    if (!error.localCommitted) return document && { answer: { current: document, type: "conflicted" } };
    const note = error.message;
    if (document) return { answer: { document, rev: document.rev, type: "accepted" }, note };
    // Said by this phone: the answer came after something newer. Said by the
    // server: asking again with the same key returns the saved event.
    return error.status === undefined || error.code === "event-mutation-no-longer-active" ? { answer: accepted(), note } : { answer: { type: "lost" } };
  }

  return { read, save };
}

/** A write that shows nothing before the server confirms it goes after the changes on their way. */
async function afterChanges<R>(event: Event, write: (event: Event) => Promise<R>): Promise<R> {
  const revision = await eventChanges.settled(event.id, event.revision ?? 0);
  return write({ ...event, revision: revision || undefined });
}

/** The reminder that was chosen in the same form: set when the event is saved, now or later. */
export type WithReminder = Readonly<{ reminder?: Reminder }>;

/** The reminder of an event as the person last chose it, saved or not. */
export function shownReminder(event: Event): ReminderRule {
  const waiting = eventChanges.waitingReminder(event.id);
  return waiting ?? (waiting === null ? inheritedReminderRule(event) : effectiveReminderRule(event));
}

/**
 * What to set so that `event` reminds by `rule`; nothing when it already does.
 * A rule that the event would inherit is not stored as its own: a later change
 * of the calendar's rule would then not reach it.
 */
export function reminderChange(event: Event, rule: ReminderRule): Reminder | undefined {
  const chosen = sameRule(rule, inheritedReminderRule(event)) ? null : rule;
  const rules = reminderRules();
  const waiting = eventChanges.waitingReminder(event.id);
  if (waiting === undefined && !rules) return chosen;
  const now = waiting === undefined ? rules!.events[event.id] ?? null : waiting;
  return isSameReminder(now, chosen) ? undefined : chosen;
}

/** Shows a new event now and resolves when it is saved. */
export async function addEvent(event: EventWriteRequest, api: Api, options?: WithReminder): Promise<void> {
  if (isShownWhenNew(event)) await eventChanges.create({ ...event, revision: undefined }, api, options);
  else {
    await useEventsStore.getState().addEvent(event, api);
    await eventChanges.setReminder(event, options?.reminder, api);
  }
}

/** Shows an edit now where it can be, and resolves with the saved event. */
export async function updateEvent(edited: EventWriteRequest, api: Api, options?: WithReminder & { keep?: boolean }): Promise<Event> {
  const patch = isUnchanged(edited) ? {} : shownPatch(savedEvent(edited.id) ?? edited, edited);
  if (patch) return eventChanges.edit(edited, patch, api, options);
  return afterChanges(edited, async (event) => {
    const saved = await useEventsStore.getState().updateEvent(event, api);
    eventChanges.recordWrite(event.id, event.revision ?? 0, saved.revision ?? 0);
    await eventChanges.setReminder(saved, options?.reminder, api);
    return saved;
  });
}

/** An event dragged elsewhere, not saved yet. It keeps its own kind of time unless `isAllDay` changes it. */
export function draggedEvent(event: Event, start: Date, end: Date, isAllDay = event.isAllDay): EventWriteRequest {
  const { timeZone } = Intl.DateTimeFormat().resolvedOptions();
  return hasKnownEventTime(event) ? movedEvent(event, start, end, timeZone, isAllDay) : editedEvent(event, { ...event, end, isAllDay, start });
}

/** Drags an event to another time. */
export const moveEvent = async (event: Event, start: Date, end: Date, api: Api, isAllDay = event.isAllDay): Promise<Event> =>
  updateEvent(draggedEvent(event, start, end, isAllDay), api, { keep: true });

/** Puts a dragged event back, with the kind of time and the zone it had. */
export async function undoMove(saved: Event, before: Event, api: Api): Promise<Event> {
  const timeEdit = timeEditOf(before);
  if (!timeEdit) return moveEvent(saved, before.start, before.end, api, before.isAllDay);
  const { end, isAllDay, start, timeModel } = before;
  return updateEvent({ ...editedEvent(saved, { ...saved, end, isAllDay, start, timeModel }), timeEdit }, api, { keep: true });
}

/** Makes an event anew that someone else deleted, with the person's changes. */
export function recreateEvent({ item, op }: Failed<Event>, api: Api) {
  const event = { ...withFields(item, { ...op.was, ...op.patch }), id: uuidv7(), revision: undefined };
  const timeEdit = timeEditOf(event);
  return addEvent(timeEdit ? { ...event, timeEdit } : event, api, { reminder: reminderOf(op) });
}

function deletesWhole(event: Event) {
  const { calendars } = useCalendarsStore.getState();
  return !event.seriesID && eventRemovedWhole(event, calendars);
}

/** Resolves when the event is gone from the screen. */
export async function removeEvent(event: Event, api: Api, unlinkCalendarID?: string): Promise<void> {
  if (!unlinkCalendarID && deletesWhole(event)) return eventChanges.remove(event, api);
  return afterChanges(event, (latest) => useEventsStore.getState().removeEvent(latest, api, unlinkCalendarID));
}

type StoreActions = ReturnType<typeof useEventsStore.getState>;

export const linkEvent: StoreActions["linkEvent"] = (event, calendarID, api) =>
  afterChanges(event, (latest) => useEventsStore.getState().linkEvent(latest, calendarID, api));

export const forkEvent: StoreActions["forkEvent"] = (event, calendarID, api) =>
  afterChanges(event, (latest) => useEventsStore.getState().forkEvent(latest, calendarID, api));

export const applyEventScope: StoreActions["applyEventScope"] = (event, request, api) =>
  afterChanges(event, (latest) => useEventsStore.getState().applyEventScope(latest, { ...request, expectedRevision: latest.revision! }, api));

function overlay(events: Event[]): Event[] {
  const shown = eventChanges.apply(events);
  if (shown.length === events.length) return shown;
  // Exceptions of a series have no meaning without it.
  const ids = new Set(shown.map((event) => event.id));
  const deleted = new Set(events.filter((event) => !ids.has(event.id)).map((event) => event.id));
  return deleted.size ? shown.filter((event) => !event.seriesID || !deleted.has(event.seriesID)) : shown;
}

/** The events as the person should see them. What outlives the app reads the store. */
export const shownEvents = () => overlay(useEventsStore.getState().events);

export function useShownEvents(): Event[] {
  const events = useEventsStore((state) => state.events);
  const changes = useStore(eventChanges.store);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `overlay` reads `changes`.
  return useMemo(() => overlay(events), [events, changes]);
}
