import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { NotFoundError } from "@musubi/types";
import { db } from "..";
import { calendars, eventOutbox, events, externalEvents, externalEventTombstones } from "../schema";
import type { DbTransaction } from "./calendars";
import { lockCalendarLifecycle } from "./calendar-lifecycle";
import { DISCARDED_CHANGE } from "./event-discard-occurrence";
import { eventDiscardFingerprint, eventDiscardPlan, type EventDiscardPlan } from "./event-discard-rule";
import { lockExternalEventAddress } from "./event-outbox-deletions";
import {
  deleteExternalEventInTransaction, linkEventToCalendarsInTransaction, patchEventAndCalendarLinksInTransaction,
  replaceExternalEventResourceInTransaction, unlinkEventFromCalendarsInTransaction, upsertExternalEventInTransaction,
  type ExternalEventResourceObservation,
} from "./external";
import type { ExternalCalendarAccessContext } from "./external-access";
import { lockGraphFamilyAddress, replaceGraphFamilyInTransaction, type GraphFamilyContext, type GraphFamilyObservation } from "./graph-family";
import { microsoftPrivateAccess } from "./microsoft-access";

/** Why a discard cannot run. `stale`: the event, its change or the calendar is
 * not what the discard was offered for. `unavailable`: the calendar's version
 * could not be read or taken. Neither changes anything. */
export class EventDiscardError extends Error {
  constructor(readonly code: "stale" | "unavailable") { super(code); }
}

type Upsert = Parameters<typeof upsertExternalEventInTransaction>;
/** What the calendar holds, read after the discard was asked for and in the
 * shape a pull applies. `absent`: nothing of a new event is there, or nothing
 * had to be read. `gone`: the event is no longer there. */
export type EventDiscardRead =
  | { kind: "absent" } | { kind: "gone" }
  | { kind: "event"; externalID: string; values: Upsert[7]; etag: string | null; icalUid: string | null; creationOperationID?: string; time?: Upsert[11];
      providerOccurrence?: Upsert[12]; providerState?: Upsert[13]; reminderTimeEvidence?: Upsert[14]; sourceSeriesID?: string; followsSeries: boolean }
  | { kind: "resource"; resourceID: string; observations: ExternalEventResourceObservation[] }
  | { kind: "family"; context: GraphFamilyContext; observation: GraphFamilyObservation };

/** Deliveries queued for linked calendars, and the calendars the event left. */
export type EventDiscardResult = { queued: string[]; left: { calendars: string[]; revision: number; removed: boolean } | null };

function ownedChange(userID: string, eventID: string, operationID: string) {
  return and(eq(eventOutbox.id, operationID), eq(eventOutbox.eventID, eventID), eq(eventOutbox.userID, userID));
}

/** What a discard has to read and will do, or null when this change was
 * already discarded: a repeated request answers with the current state. */
export async function prepareEventDiscard(userID: string, eventID: string, operationID: string, expectedRevision: number) {
  return db.transaction(async tx => {
    const [row] = await tx.select().from(eventOutbox).where(ownedChange(userID, eventID, operationID));
    if (!row) throw new NotFoundError("Delivery operation not found.");
    if (row.status === "not-needed" && row.errorCode === DISCARDED_CHANGE) return null;
    const plan = await eventDiscardPlan(tx, row, userID);
    if (!plan || plan.event.revision !== expectedRevision) throw new EventDiscardError("stale");
    const [calendar] = await tx.select({ color: calendars.color }).from(calendars).where(eq(calendars.id, row.calendarID));
    if (!calendar) throw new EventDiscardError("stale");
    return { plan, color: calendar.color, fingerprint: eventDiscardFingerprint(plan) };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}
export type PreparedEventDiscard = NonNullable<Awaited<ReturnType<typeof prepareEventDiscard>>>;

/** The access a pull of this calendar works under, as the plan saw it. */
export function eventDiscardAccess({ row, link }: EventDiscardPlan): ExternalCalendarAccessContext | undefined {
  return row.provider === "caldav" || link.providerAccessRole !== null
    ? { provider: row.provider as "google" | "caldav" | "microsoft", linkID: link.id, revision: link.providerAccessRevision, userID: link.userID, accountID: link.accountID, externalCalendarID: link.externalCalendarID }
    : undefined;
}

/** Drops one unsent change and takes what the calendar holds through the
 * pull's own path, in one transaction. Whatever moved since the plan was made
 * (an edit, a retry, a pull, the person's access) makes it stale. Nothing is
 * written to the event's calendar and no guest is told anything; only the
 * event's copies in linked calendars follow, as they do after a pull. */
export async function discardEventChange(prepared: PreparedEventDiscard, read: EventDiscardRead): Promise<EventDiscardResult> {
  const { row: { id, userID, eventID, calendarID, provider } } = prepared.plan;
  return db.transaction(async tx => {
    const { links, address } = prepared.plan;
    if (read.kind === "family") await lockGraphFamilyAddress(tx, read.context.address);
    else await lockCalendarLifecycle(tx, [...new Set([calendarID, ...links.current, ...links.restored])], "shared");
    if (address) await lockExternalEventAddress(tx, provider, calendarID, address);
    const root = prepared.plan.event.seriesID ?? eventID;
    await tx.select({ id: events.id }).from(events).where(eq(events.id, root)).for("update");
    await tx.select({ id: events.id }).from(events).where(eq(events.seriesID, root)).orderBy(events.id).for("update");
    await tx.select({ id: eventOutbox.id }).from(eventOutbox).where(eq(eventOutbox.eventID, eventID)).orderBy(eventOutbox.id).for("update");
    const [row] = await tx.select().from(eventOutbox).where(ownedChange(userID, eventID, id));
    // Two presses at once: the second finds the change already dropped.
    if (row?.status === "not-needed" && row.errorCode === DISCARDED_CHANGE) return { queued: [], left: null };
    const plan = row && await eventDiscardPlan(tx, row, userID, true);
    if (!plan || eventDiscardFingerprint(plan) !== prepared.fingerprint) throw new EventDiscardError("stale");

    const deliveries = async () => (await tx.select({ id: eventOutbox.id }).from(eventOutbox).innerJoin(events, eq(events.id, eventOutbox.eventID))
      .where(sql`${events.id} = ${root} or ${events.seriesID} = ${root}`)).map(item => item.id);
    const before = new Set(await deliveries());
    await dropChange(tx, plan);
    const left = await returnToCalendars(tx, plan, read);
    await takeCalendarVersion(tx, plan, read);
    const queued = (await deliveries()).filter(item => !before.has(item));
    if (!left.length) return { queued, left: null };
    const [saved] = await tx.select({ revision: events.revision, deletedAt: events.deletedAt }).from(events).where(eq(events.id, eventID));
    return { queued, left: { calendars: left, revision: saved!.revision, removed: saved!.deletedAt !== null } };
  });
}

/** Settles the change, the earlier ones it replaced and a move's creates. */
async function dropChange(tx: DbTransaction, plan: EventDiscardPlan) {
  const settled = { status: "not-needed" as const, updatedAt: new Date() };
  await tx.update(eventOutbox).set({ ...settled, errorCode: DISCARDED_CHANGE }).where(inArray(eventOutbox.id, [plan.row.id, ...plan.siblings.map(item => item.id)]));
  const replaced = plan.row.payload.resolution?.replacedOperationIDs ?? [];
  if (replaced.length) await tx.update(eventOutbox).set(settled).where(and(inArray(eventOutbox.id, replaced), eq(eventOutbox.eventID, plan.row.eventID),
    eq(eventOutbox.externalCalendarLinkID, plan.row.externalCalendarLinkID), eq(eventOutbox.status, "cancelled"), eq(eventOutbox.errorCode, "superseded-by-resolution")));
}

/** Puts the event back in the calendars it had, with its address in this one.
 * Returns the calendars it leaves. */
async function returnToCalendars(tx: DbTransaction, plan: EventDiscardPlan, read: EventDiscardRead) {
  const { row, event, link, links } = plan;
  if (plan.effect === "remove") {
    if (read.kind !== "absent") throw new EventDiscardError("stale");
    const removed = await patchEventAndCalendarLinksInTransaction(tx, event.id, event.revision, { calendars: [] }, true);
    if (removed.status !== "saved") throw new EventDiscardError("stale");
    return links.current;
  }
  if (plan.mapping || read.kind === "gone" && plan.effect === "restore") return [];
  // A move back needs the event where it came from.
  if (read.kind !== "event" && read.kind !== "resource") throw new EventDiscardError("stale");
  const left = links.current.filter(id => !links.restored.includes(id));
  await unlinkEventFromCalendarsInTransaction(tx, event.id, left);
  await linkEventToCalendarsInTransaction(tx, event.id, links.restored.filter(id => !links.current.includes(id)));
  const [taken] = await tx.select({ id: externalEvents.id }).from(externalEvents).where(and(eq(externalEvents.provider, row.provider),
    eq(externalEvents.calendarID, row.calendarID), eq(externalEvents.externalEventID, row.externalEventID!)));
  if (taken) throw new EventDiscardError("stale");
  await tx.delete(externalEventTombstones).where(and(eq(externalEventTombstones.externalCalendarLinkID, link.id), eq(externalEventTombstones.externalEventID, row.externalEventID!)));
  const revision = event.revision + 1;
  await tx.update(events).set({ deletedAt: null, revision }).where(eq(events.id, event.id));
  await tx.insert(externalEvents).values({ provider: row.provider, eventID: event.id, calendarID: row.calendarID, externalCalendarID: row.externalCalendarID,
    externalEventID: row.externalEventID!, etag: null, icalUid: row.icalUid,
    readRedactionRevision: row.provider === "microsoft" && microsoftPrivateAccess(link.providerAccessRole) === false ? revision : null });
  return left;
}

async function takeCalendarVersion(tx: DbTransaction, plan: EventDiscardPlan, read: EventDiscardRead) {
  const { row, event, address } = plan, { provider, userID, calendarID, externalCalendarID } = row, access = eventDiscardAccess(plan);
  if (plan.effect === "remove") return;
  if (read.kind === "absent" || (read.kind === "family") !== (plan.read === "family")) throw new EventDiscardError("stale");
  if (read.kind === "family") {
    await replaceGraphFamilyInTransaction(tx, read.context, read.observation, row.id);
    return;
  }
  if (read.kind === "gone") {
    if (!plan.mapping) return;
    await deleteExternalEventInTransaction(tx, provider, calendarID, address!, access);
    const [saved] = await tx.select({ deletedAt: events.deletedAt }).from(events).where(eq(events.id, event.id));
    if (!saved?.deletedAt) throw new EventDiscardError("stale");
    return;
  }
  if (read.kind === "event" && read.followsSeries && event.seriesID && plan.links.current.length === 1) {
    // The calendar has no exception for this slot, so none is kept here: the
    // series fills it, and `reclaimDiscardedOccurrence` takes a later one.
    await tx.update(events).set({ deletedAt: event.deletedAt ?? new Date(), revision: sql`${events.revision} + 1` }).where(eq(events.id, event.id));
    await tx.delete(externalEvents).where(eq(externalEvents.id, plan.mapping!.id));
    return;
  }
  const [target, etag] = read.kind === "event" ? [read.externalID, read.etag] : [read.resourceID, read.observations.find(item => item.externalId === read.resourceID)?.etag ?? null];
  if (target !== address || etag === null) throw new EventDiscardError("unavailable");
  // The stored version is the one the change was made against. Without it the
  // read is applied whole, even when the calendar never changed.
  const family = and(eq(externalEvents.provider, provider), eq(externalEvents.calendarID, calendarID),
    provider === "caldav" ? sql`(${externalEvents.externalEventID} = ${address} or ${externalEvents.externalSeriesID} = ${address})` : eq(externalEvents.externalEventID, address));
  await tx.update(externalEvents).set({ etag: null }).where(family);
  if (read.kind === "resource") await replaceExternalEventResourceInTransaction(tx, provider, userID, calendarID, externalCalendarID, read.resourceID, read.observations, access);
  else {
    // A version without a time model does not say that a cancellation is over.
    if (event.isCanceled && !read.time) await tx.update(events).set({ isCanceled: false, revision: sql`${events.revision} + 1` }).where(eq(events.id, event.id));
    await upsertExternalEventInTransaction(tx, false, provider, userID, calendarID, externalCalendarID, read.externalID, read.values, read.etag, read.icalUid,
      read.creationOperationID, read.time, read.providerOccurrence, read.providerState, read.reminderTimeEvidence, read.sourceSeriesID, access);
  }
  const defined = row.payload.caldavSeries?.write.newDefinition?.id;
  if (defined) {
    // An exception that only this change defined leaves no address behind.
    const [unused] = await tx.select({ id: events.id }).from(events).where(and(eq(events.id, defined), isNotNull(events.deletedAt)));
    if (unused) await tx.delete(externalEvents).where(and(eq(externalEvents.eventID, unused.id), eq(externalEvents.calendarID, calendarID)));
  }
  const [saved] = await tx.select({ etag: externalEvents.etag, deletedAt: events.deletedAt }).from(externalEvents).innerJoin(events, eq(events.id, externalEvents.eventID))
    .where(and(eq(externalEvents.provider, provider), eq(externalEvents.calendarID, calendarID), eq(externalEvents.externalEventID, address)));
  if (!saved || saved.deletedAt || saved.etag !== etag) throw new EventDiscardError("stale");
}
