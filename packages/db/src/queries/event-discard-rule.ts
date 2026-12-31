import { and, eq, inArray, ne, or, sql } from "drizzle-orm";
import type { EventDiscardField, EventDiscardEffect } from "@musubi/types";
import { calendarEvents, calendarMembers, eventOutbox, events, externalCalendars, externalEvents } from "../schema";
import type { DbTransaction } from "./calendars";
import { stoppedGraphOccurrenceContent, type EventOutboxRow } from "./event-outbox";
import { assertEventDeliveryDestination, EventDeliveryRetryError, eventDeliveryOnlyObserves } from "./event-delivery-retry";
import { decodeEventOutboxOperation } from "./outbox-operation";

type EventRow = typeof events.$inferSelect;
type MappingRow = typeof externalEvents.$inferSelect;

/** What a discard of one unsent change does, and what it read to decide it. */
export type EventDiscardPlan = {
  row: EventOutboxRow; event: EventRow; link: typeof externalCalendars.$inferSelect;
  /** `revert`: the edited event takes the calendar's version. `restore`: the
   * deleted or canceled event comes back. `move-back`: it returns to the
   * calendar it was moved from. `remove`: the new event is removed. */
  effect: EventDiscardEffect;
  drops: EventDiscardField[] | null;
  /** What has to be read first: nothing, that the calendar has no such event,
   * the event (or its whole CalDAV resource), or a complete Outlook series. */
  read: "none" | "absence" | "item" | "family";
  /** The provider's address of what is read; null for a new event. */
  address: string | null;
  /** The event's own address in the calendar, if it still has one. */
  mapping: MappingRow | null;
  /** Calendars the event is linked to now, and once the change is dropped. */
  links: { current: string[]; restored: string[] };
  /** Unsent creates of the same move, dropped with it. */
  siblings: EventOutboxRow[];
};

const STOPPED: readonly string[] = ["conflict", "blocked", "not-written"];
/** The provider may hold what these creates sent. */
const CREATE_MAY_EXIST: readonly string[] = ["create-recovery-unavailable", "create-outcome-unknown"];
const open = sql`${eventOutbox.status} not in ('completed', 'not-needed', 'cancelled')`;
const jsonFields: Record<string, EventDiscardField> = {
  title: "title", start: "time", end: "time", isAllDay: "time", timeModel: "time", time: "time",
  description: "description", location: "location", url: "url", recurrence: "repeat",
};

/** Never sent and not being sent: no attempt whose outcome is open, no
 * request marked as started, and no result kept from the provider. */
function neverSent(row: EventOutboxRow) {
  const { organizer, rsvp, graphMeetingCancellation, graphOccurrenceContent } = row.payload;
  return !row.uncertain && !row.leaseToken && !row.resultRef && !row.personalReadRecovery
    && !organizer?.dispatch && !rsvp?.graphDispatch && !rsvp?.caldavDelivery?.startedAt && !graphMeetingCancellation?.dispatch && !graphOccurrenceContent?.dispatch
    && !(row.errorCode && CREATE_MAY_EXIST.includes(row.errorCode));
}

/** The fields whose saved changes go; null when the change does not say. */
function droppedFields(row: EventOutboxRow, event: EventRow): EventDiscardField[] | null {
  const { payload } = row;
  if (payload.rsvp) return ["response"];
  if (payload.reminderEdit || payload.reminderInstance) return ["reminders"];
  let changed: Record<string, unknown> | undefined;
  const request = payload.organizer?.request;
  if (request?.action === "update") changed = request.patch;
  else if (payload.graphOccurrenceContent) changed = payload.graphOccurrenceContent.request.patch;
  else if (payload.caldavSeries) changed = { ...payload.caldavSeries.write.patch, ...(payload.caldavSeries.write.time ? { time: true } : {}) };
  else if (payload.googleOccurrence) {
    const before = payload.googleOccurrence.baseline as Record<string, unknown>, after = event as Record<string, unknown>;
    const value = (item: unknown) => item instanceof Date ? item.toISOString() : JSON.stringify(item ?? null).replace(/^"|"$/g, "");
    changed = Object.fromEntries(Object.keys(jsonFields).filter(key => key in after && value(before[key]) !== value(after[key])).map(key => [key, true]));
  } else changed = payload.patch;
  const fields = new Set(Object.entries(changed ?? {}).filter(([, item]) => item !== undefined).flatMap(([key]) => jsonFields[key] ?? []));
  return fields.size ? [...fields] : null;
}

/** The one rule for whether a saved event change can be discarded, used to
 * offer it and again, with `lock`, to do it. Null when it cannot be done
 * truthfully: something of it was or may have been sent, a later change waits
 * behind it, the event's content is not this calendar's to decide, or the
 * change is part of an operation that would be left half done. */
export async function eventDiscardPlan(tx: DbTransaction, row: EventOutboxRow, userID: string, lock = false): Promise<EventDiscardPlan | null> {
  const { payload } = row;
  if (row.userID !== userID || !STOPPED.includes(row.status) || !neverSent(row)
    || payload.caldavAlarm || payload.caldavSplit || payload.graphCreateAdoption || payload.contentRemoved && row.action !== "delete"
    || eventDeliveryOnlyObserves(row, userID) || decodeEventOutboxOperation(row).kind === "blocked") return null;
  try { await assertEventDeliveryDestination(tx, row, userID, lock); }
  catch (error) { if (error instanceof EventDeliveryRetryError) return null; throw error; }
  const [event] = await tx.select().from(events).where(eq(events.id, row.eventID));
  const [link] = await tx.select().from(externalCalendars).where(eq(externalCalendars.id, row.externalCalendarLinkID));
  if (!event || !link || event.revision !== row.revision || event.originCalendarID !== row.calendarID) return null;

  const mutation = await tx.select().from(eventOutbox).where(and(eq(eventOutbox.actorID, row.actorID), eq(eventOutbox.mutationID, row.mutationID), ne(eventOutbox.id, row.id))).orderBy(eventOutbox.id);
  if (mutation.some(item => item.eventID !== row.eventID)) return null;
  const current = (await tx.select({ id: calendarEvents.calendarID }).from(calendarEvents).where(eq(calendarEvents.eventID, event.id)).orderBy(calendarEvents.calendarID)).map(item => item.id);
  const children = await tx.select({ id: events.id, creatorID: events.creatorID, originCalendarID: events.originCalendarID, deletedAt: events.deletedAt }).from(events).where(eq(events.seriesID, event.id));
  const mappings = await tx.select().from(externalEvents).where(and(eq(externalEvents.eventID, event.id), eq(externalEvents.calendarID, row.calendarID), eq(externalEvents.provider, row.provider)));
  if (mappings.length > 1 || mappings.some(item => item.externalCalendarID !== row.externalCalendarID)) return null;
  const mapping = mappings[0] ?? null;
  const siblingRows = event.seriesID ? await tx.select({ id: events.id }).from(events).where(eq(events.seriesID, event.seriesID)) : [];
  const family = row.provider === "google"
    ? [event.id, ...(event.seriesID ? [event.seriesID] : [])]
    : [event.id, ...children.map(item => item.id), ...(event.seriesID ? [event.seriesID, ...siblingRows.map(item => item.id)] : [])];
  // A change that waits, runs or may have been sent for the same item of the
  // calendar is not this one's to drop, and would be judged by a new version.
  if ((await tx.select({ id: eventOutbox.id }).from(eventOutbox).where(and(inArray(eventOutbox.eventID, family), ne(eventOutbox.id, row.id),
    eq(eventOutbox.externalCalendarLinkID, row.externalCalendarLinkID), open)).limit(1)).length) return null;

  const base = { row, event, link, mapping, siblings: [] as EventOutboxRow[], links: { current, restored: current } };
  if (row.action === "create") {
    // Nothing of a new event is at the calendar, so there is no version to
    // return to: only an event that exists nowhere else can go with it.
    if (event.deletedAt || event.revision !== 1 || event.seriesID || children.length || mapping || mutation.length
      || current.length !== 1 || current[0] !== row.calendarID || row.remoteSnapshot && !row.remoteSnapshot.deleted) return null;
    const untouched = row.attempts === 0 || !!payload.organizer;
    if (!untouched && payload.createIdentityVersion !== 1) return null;
    return { ...base, effect: "remove", drops: null, read: untouched ? "none" : "absence", address: null, links: { current, restored: [] } };
  }

  if (!row.externalEventID) return null;
  if (mapping && !payload.caldavSeries && !payload.caldavSeriesDeletion && mapping.externalEventID !== row.externalEventID) return null;
  const tracked = row.provider === "microsoft" && await trackedOutlookSeries(tx, row, event, mapping);
  if (tracked === null) return null;
  const address = tracked || row.provider === "caldav" && mapping?.externalSeriesID || mapping?.externalEventID || row.externalEventID;
  const read = tracked ? "family" as const : "item" as const;
  const owned = event.creatorID === userID && children.every(item => item.creatorID === userID && item.originCalendarID === row.calendarID);
  if ((tracked || event.seriesID || event.recurrence || children.length) && !owned) return null;

  if (row.action === "update") {
    if (!mapping || event.deletedAt && !payload.googleOccurrence || !current.includes(row.calendarID)) return null;
    const write = payload.caldavSeries?.write;
    const returns = event.isCanceled || !!event.deletedAt || !!write?.cancelTarget || !!write?.followingDelete;
    return { ...base, effect: returns ? "restore" : "revert", drops: returns ? null : droppedFields(row, event), read, address };
  }

  // A delete saved over a complete series or a meeting keeps its address.
  if (mapping && current.includes(row.calendarID)) return { ...base, effect: "restore", drops: null, read, address };
  if (mapping || current.includes(row.calendarID) || children.length || event.seriesID || tracked) return null;
  if (event.deletedAt) return current.length ? null : { ...base, effect: "restore", drops: null, read, address, links: { current, restored: [row.calendarID] } };

  if (!payload.previousCalendars) return null;
  const before = [...new Set(payload.previousCalendars.map(id => id.toLowerCase()))].sort();
  const added = current.filter(id => !before.includes(id)), removed = before.filter(id => !current.includes(id));
  if (removed.length !== 1 || removed[0] !== row.calendarID || !await unsentMove(tx, added, mutation, userID, lock)) return null;
  return { ...base, effect: "move-back", drops: null, read, address, siblings: mutation, links: { current, restored: before } };
}

/** The Outlook series a tracked family is read by: its master's address, false
 * for a single event, null when the family cannot be read as a whole. */
async function trackedOutlookSeries(tx: DbTransaction, row: EventOutboxRow, event: EventRow, mapping: MappingRow | null) {
  if (!event.recurrence && !event.seriesID) return false;
  const [root] = event.seriesID ? await tx.select().from(events).where(eq(events.id, event.seriesID)) : [event];
  const [address] = await tx.select().from(externalEvents).where(and(eq(externalEvents.eventID, root!.id), eq(externalEvents.calendarID, row.calendarID), eq(externalEvents.provider, "microsoft")));
  const ids = [root!.id, ...(await tx.select({ id: events.id }).from(events).where(eq(events.seriesID, root!.id))).map(item => item.id)];
  // The complete replacement refuses these too; offering would only fail.
  const settled = or(and(eq(eventOutbox.status, "cancelled"), eq(eventOutbox.errorCode, "superseded-by-resolution")), stoppedGraphOccurrenceContent());
  const [stopped] = await tx.select({ id: eventOutbox.id }).from(eventOutbox).where(and(inArray(eventOutbox.eventID, ids), ne(eventOutbox.id, row.id), eq(eventOutbox.status, "cancelled"), sql`not ${settled}`)).limit(1);
  if (!address?.icalUid || !mapping || stopped || root!.isCanceled || !root!.recurrence || !["zoned", "all-day"].includes(root!.timeModel?.kind ?? "")) return null;
  return address.externalEventID;
}

/** Every calendar the move added holds nothing yet: a local calendar, or one
 * whose create never left. The person must be able to edit events in each. */
async function unsentMove(tx: DbTransaction, added: string[], mutation: EventOutboxRow[], userID: string, lock: boolean) {
  if (mutation.some(item => item.action !== "create" || item.userID !== userID || !added.includes(item.calendarID) || !neverSent(item) || item.payload.organizer
    || !(STOPPED.includes(item.status) || item.status === "pending") || item.attempts > 0)) return false;
  if (!added.length) return !mutation.length;
  const query = tx.select({ calendarID: calendarMembers.calendarID }).from(calendarMembers).where(and(inArray(calendarMembers.calendarID, added), eq(calendarMembers.userID, userID), inArray(calendarMembers.role, ["owner", "editor"])));
  if ((lock ? await query.for("share") : await query).length !== added.length) return false;
  const targets = await tx.select({ id: externalCalendars.id }).from(externalCalendars).where(and(inArray(externalCalendars.calendarID, added), eq(externalCalendars.supportsEvents, true)));
  return targets.length === mutation.length && targets.every(target => mutation.filter(item => item.externalCalendarLinkID === target.id).length === 1);
}

/** Equal only while nothing the decision or the provider read rests on
 * changed: the event, the change, its address and version, the calendar's
 * access, the event's calendars and the moves' other half. */
export function eventDiscardFingerprint(plan: EventDiscardPlan) {
  const seen = plan.row.remoteSnapshot;
  return JSON.stringify([plan.effect, plan.read, plan.address, plan.event.revision, plan.row.status, plan.row.attempts, seen ? [seen.etag, seen.deleted] : null,
    plan.mapping && [plan.mapping.id, plan.mapping.externalEventID, plan.mapping.etag], plan.link.id, plan.link.providerAccessRevision,
    plan.links, plan.siblings.map(item => [item.id, item.status, item.attempts])]);
}
