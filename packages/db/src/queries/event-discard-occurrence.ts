import { and, eq, isNotNull, or, sql } from "drizzle-orm";
import type { OccurrenceStart } from "@musubi/types";
import { calendarEvents, eventOutbox, events, externalEvents } from "../schema";
import type { DbTransaction } from "./calendars";

/** Stored on every change a discard dropped. */
export const DISCARDED_CHANGE = "change-discarded";

type Occurrence = {
  provider: "google" | "caldav"; userID: string; calendarID: string; externalCalendarID: string; externalEventID: string;
  icalUid: string | null; externalSeriesID: string; seriesID: string; originalStart: OccurrenceStart;
};

/** A discarded change of one occurrence leaves its slot to the series: the
 * local exception is a tombstone without an address. When the calendar later
 * sends an exception for that slot, it takes the tombstone's identity, since a
 * series has one local row per slot. Refuses while any change of it is open. */
export async function reclaimDiscardedOccurrence(tx: DbTransaction, value: Occurrence): Promise<boolean> {
  const [retired] = await tx.select().from(events).where(and(eq(events.seriesID, value.seriesID),
    sql`${events.originalStart} = ${JSON.stringify(value.originalStart)}::jsonb`, isNotNull(events.deletedAt))).for("update");
  if (!retired || retired.creatorID !== value.userID || retired.originCalendarID !== value.calendarID) return false;
  const source = and(eq(eventOutbox.provider, value.provider), eq(eventOutbox.userID, value.userID), eq(eventOutbox.calendarID, value.calendarID));
  const [receipt] = await tx.select({ id: eventOutbox.id }).from(eventOutbox).where(and(source,
    eq(eventOutbox.status, "not-needed"), eq(eventOutbox.errorCode, DISCARDED_CHANGE),
    or(eq(eventOutbox.eventID, retired.id), and(eq(eventOutbox.eventID, value.seriesID),
      sql`${eventOutbox.payload}->'caldavSeries'->'write'->'newDefinition'->>'id' = ${retired.id}`)))).limit(1);
  if (!receipt) return false;
  const mapped = await tx.select({ id: externalEvents.id }).from(externalEvents).where(eq(externalEvents.eventID, retired.id)).limit(1);
  const open = await tx.select({ id: eventOutbox.id }).from(eventOutbox).where(and(eq(eventOutbox.eventID, retired.id),
    sql`${eventOutbox.status} not in ('completed', 'not-needed', 'cancelled')`)).limit(1);
  const links = await tx.select({ calendarID: calendarEvents.calendarID }).from(calendarEvents).where(eq(calendarEvents.eventID, retired.id));
  if (mapped.length || open.length || links.length !== 1 || links[0]!.calendarID !== value.calendarID) return false;
  await tx.insert(externalEvents).values({ provider: value.provider, eventID: retired.id, calendarID: value.calendarID, externalCalendarID: value.externalCalendarID,
    externalEventID: value.externalEventID, etag: null, icalUid: value.icalUid, externalSeriesID: value.externalSeriesID, originalStart: value.originalStart });
  return true;
}
