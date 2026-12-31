import {
  editedEvent,
  eventContentPatch,
  hasKnownEventTime,
  type Event,
  type EventScopeRequest,
  type EventTimeEdit,
  type EventTimeModel,
  type EventWriteRequest,
} from "@musubi/types";
import type { Document, Fields } from "./fields";
import { resolveEventTimeEdit } from "./time-edit";
import { instantToCivil } from "./time-zone";

/**
 * The parts of an event that may change on screen before the server confirms
 * them. Anything else (calendars, a rule, people) reaches further than this one
 * event, so it waits for the server.
 */
const CONTENT = ["title", "color", "description", "location", "url"] as const;
type ContentField = (typeof CONTENT)[number];
export type ShownField = ContentField | "time";

export const EVENT_FIELD_LABELS: Record<ShownField, string> = {
  color: "Colour", description: "Notes", location: "Location", time: "Time", title: "Title", url: "Link",
};

/** Start, end and their meaning conflict together, so they are one field. */
export type EventTime = Readonly<{
  end: string;
  isAllDay: boolean;
  start: string;
  timeModel: EventTimeModel | null;
}>;

function timeOf(event: Pick<Event, "end" | "isAllDay" | "start" | "timeModel">): EventTime {
  return {
    end: event.end.toISOString(),
    isAllDay: event.isAllDay,
    start: event.start.toISOString(),
    timeModel: event.timeModel && event.timeModel.kind !== "legacy-unknown" ? event.timeModel : null,
  };
}

/** JSON values only: the machine compares them. */
export function eventDocument(event: Event & { deletedAt?: Date | null }, rev: number): Document {
  if (event.deletedAt) return { fields: null, rev };
  const content = CONTENT.map((field) => [field, event[field] ?? null] as const);
  return { fields: { ...Object.fromEntries(content), time: timeOf(event) }, rev };
}

export function withFields(event: Event, fields: Fields): Event {
  const { time, ...content } = fields as Fields & { time?: EventTime };
  const next = { ...event, ...content };
  if (!time) return next;
  return {
    ...next,
    end: new Date(time.end),
    isAllDay: time.isAllDay,
    start: new Date(time.start),
    timeModel: time.timeModel ?? (hasKnownEventTime(event) ? null : event.timeModel),
  };
}

function contentFields(patch: object): Fields | undefined {
  const entries = Object.entries(patch).filter(([, value]) => value !== undefined);
  if (!entries.every(([field]) => (CONTENT as readonly string[]).includes(field))) return undefined;
  return Object.fromEntries(entries.map(([field, value]) => [field, value ?? null]));
}

/** Is a reminder the most that this edit can change? */
export const isUnchanged = ({ contentPatch, scopeEdit, timeEdit }: EventWriteRequest) =>
  !!contentPatch && !scopeEdit && !timeEdit && Object.values(contentPatch).every(value => value === undefined);

/** What an edit changes on screen, or nothing when it must wait for the server. */
export function shownPatch(saved: Event, edited: EventWriteRequest): Fields | undefined {
  if (!edited.contentPatch || saved.seriesID || saved.originalStart) return undefined;
  if (edited.scopeEdit && (edited.scopeEdit.updates.length !== 1 || edited.scopeEdit.creates.length > 0)) return undefined;
  const { end, isAllDay, start, ...rest } = edited.contentPatch;
  const content = contentFields(rest);
  if (!content) return undefined;
  if (!edited.timeEdit && end === undefined && isAllDay === undefined && start === undefined) return content;
  // A new time of a series moves occurrences and their exceptions. An event with
  // a civil time takes a new one only as an explicit time edit.
  if (saved.recurrence || (!edited.timeEdit && hasKnownEventTime(saved))) return undefined;
  const time = edited.timeEdit
    ? resolveEventTimeEdit(edited.timeEdit)
    : { end: end ?? saved.end, isAllDay: isAllDay ?? saved.isAllDay, start: start ?? saved.start, timeModel: saved.timeModel };
  return { ...content, time: timeOf(time) };
}

/**
 * May a new event be shown before the server has it? A rule, people, a place in
 * a series and an explicit kind of time can be refused for reasons that only the form can fix.
 */
export function isShownWhenNew(event: EventWriteRequest) {
  return !(event.recurrence || event.hasAttendees || event.scopeEdit || event.timeEdit || hasKnownEventTime(event));
}

/** The same question for the scope endpoint: only whole-series content. */
export function shownScopePatch(request: EventScopeRequest): Fields | undefined {
  if (request.action !== "update" || request.scope !== "series" || request.time || request.ensureDefinition) return undefined;
  return contentFields(request.patch);
}

const DAY_MS = 86_400_000;

/** The days around an event before and after a change, to read it again. */
export function eventSpan(event: Event, patch: Fields | null): { end: Date; start: Date } {
  const both = [event, patch ? withFields(event, patch) : event];
  return {
    end: new Date(Math.max(...both.map(({ end }) => end.getTime())) + DAY_MS),
    start: new Date(Math.min(...both.map(({ start }) => start.getTime())) - DAY_MS),
  };
}

export function timeEditOf(event: Event): EventTimeEdit | undefined {
  if (!hasKnownEventTime(event)) return undefined;
  if (event.timeModel!.kind !== "all-day") return event.timeModel as EventTimeEdit;
  return {
    endDate: event.end.toISOString().slice(0, 10),
    kind: "all-day",
    startDate: event.start.toISOString().slice(0, 10),
  };
}

/**
 * An event with a civil time, dragged to other instants. It keeps its own kind
 * of time and zone; a floating event is dragged on the viewer's clock.
 *
 * Dropped among all-day events it becomes one, and then `start` and `end` are
 * UTC midnights with the last day included. Dropped back on the hours, it gets
 * the viewer's zone.
 */
export function movedEvent(event: Event, start: Date, end: Date, viewerZone: string, isAllDay = event.isAllDay): EventWriteRequest {
  const known = event.timeModel!;
  const model = isAllDay === (known.kind === "all-day") ? known
    : isAllDay ? { kind: "all-day" as const } : { kind: "zoned" as const, timeZone: viewerZone };
  let timeEdit: EventTimeEdit;
  if (model.kind === "all-day") {
    // Local day steps across a clock change are an hour off a whole day.
    const date = (value: Date) => new Date(value.getTime() + 12 * 3_600_000).toISOString().slice(0, 10);
    timeEdit = { endDate: date(end), kind: "all-day", startDate: date(start) };
  } else {
    const zone = model.kind === "zoned" ? model.timeZone : viewerZone;
    const anchors = { endLocal: instantToCivil(end, zone), startLocal: instantToCivil(start, zone) };
    timeEdit = model.kind === "zoned" ? { kind: "zoned", timeZone: zone, ...anchors } : { kind: "floating", ...anchors };
    const resolved = model.kind === "zoned" && resolveEventTimeEdit(timeEdit);
    if (resolved && (resolved.start.getTime() !== start.getTime() || resolved.end.getTime() !== end.getTime()))
      throw new Error("The clocks change at that time, so it occurs twice. Choose another time. No changes were saved.");
  }
  return { ...editedEvent(event, { ...event, ...resolveEventTimeEdit(timeEdit) }), timeEdit };
}

/** The write for one change: only what differs from what the person saw. */
export function eventWrite(event: Event, was: Fields, patch: Fields, revision: number): EventWriteRequest {
  const before = withFields(event, was);
  const after = { ...withFields(before, patch), revision };
  const write: EventWriteRequest = { ...after, contentPatch: eventContentPatch(before, after) };
  if (!("time" in patch)) return write;
  const timeEdit = timeEditOf(after);
  // One update and no new event: the complete intent of a move.
  return timeEdit ? { ...write, timeEdit } : { ...write, scopeEdit: { creates: [], updates: [write] } };
}
