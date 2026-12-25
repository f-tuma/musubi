import { and, eq, or, sql } from "drizzle-orm";
import { BadRequestError, CaldavRsvpDeliverySchema, EventSchema, GoogleRsvpDeliverySchema, type Event, type ProviderOrganizerRequest } from "@musubi/types";
import { eventOutbox, type externalEvents } from "../schema";
import type { DbTransaction } from "./calendars";
import { stoppedMicrosoftMeetingUpdate, type EventOutboxRow } from "./event-outbox";
import { goesWithNewerEdit, heldLateMail } from "./outbox-sign-in";

/** The one unfinished change of the meeting, when a newer edit takes it along:
 * an update that never left, made against the version the provider mapping
 * still holds. Any other unfinished change refuses the newer edit. The caller
 * holds the event's lock; the rows stay locked with it. */
export async function heldMeetingUpdateInTransaction(
  tx: DbTransaction, current: { id: string; revision: number }, mapping: typeof externalEvents.$inferSelect, linkID: string, actorID: string,
): Promise<EventOutboxRow | undefined> {
  const unfinished = await tx.select().from(eventOutbox).where(and(
    eq(eventOutbox.eventID, current.id),
    sql`${eventOutbox.status} not in ('completed', 'not-needed')`,
    sql`not ${stoppedMicrosoftMeetingUpdate()}`,
  )).orderBy(eventOutbox.id).for("update");
  const [held] = unfinished;
  if (!held) return undefined;
  const intent = held.payload.organizer;
  if (unfinished.length === 1 && intent?.request.action === "update" && !intent.dispatch && held.action === "update" &&
    held.externalCalendarLinkID === linkID && held.actorID === actorID && held.userID === actorID &&
    held.revision === current.revision && intent.mappingID === mapping.id && held.expectedEtag === mapping.etag && goesWithNewerEdit(held))
    return held;
  throw new BadRequestError("Reconcile the previous operation first.");
}

/** The event as the provider still has it, before the held update. */
export const eventBeforeHeldUpdate = (held: EventOutboxRow): Event => EventSchema.parse(held.payload.organizer!.sourceEvent);

/** What goes to the provider for the newer edit: the fields of both updates,
 * the newer value where both changed one. A cancellation needs no fields. */
export function withHeldUpdate(request: ProviderOrganizerRequest, held: EventOutboxRow | undefined): ProviderOrganizerRequest {
  const earlier = held?.payload.organizer?.request;
  if (request.action !== "update" || earlier?.action !== "update") return request;
  return { ...request, patch: { ...earlier.patch, ...request.patch } } as ProviderOrganizerRequest;
}

/** Ends the held change in the transaction that saves what goes out instead. */
export async function endHeldInTransaction(tx: DbTransaction, id: string, errorCode: "sent-with-newer-edit" | "replaced-by-newer-response") {
  await tx.update(eventOutbox).set({ status: "not-needed", errorCode, updatedAt: new Date() }).where(eq(eventOutbox.id, id));
}

/** No request of the response was started. A marker that cannot be read counts
 * as started. */
function responseNeverStarted({ provider, payload: { rsvp } }: EventOutboxRow) {
  if (!rsvp || rsvp.request.provider !== provider) return false;
  if (provider === "microsoft") return rsvp.graphDispatch === undefined;
  const policy = provider === "google" ? GoogleRsvpDeliverySchema.safeParse(rsvp.googleDelivery) : CaldavRsvpDeliverySchema.safeParse(rsvp.caldavDelivery);
  return policy.success && policy.data.startedAt === undefined;
}

/** The person's held response that a newer one replaces: late mail that never
 * left, to this event or, for an Outlook series, to the whole series from any
 * of its occurrences. A response is always the whole answer, so nothing of the
 * held one is kept and its event may be over. The caller holds the lock under
 * which responses to the event or its series are admitted; the row stays
 * locked with it. */
export async function heldResponseInTransaction(
  tx: DbTransaction, source: { eventID: string; calendarID: string; linkID: string; accountID: string; seriesID?: string }, actorID: string,
): Promise<{ id: string; scope?: "occurrence" | "series" } | undefined> {
  const rows = await tx.select().from(eventOutbox).where(and(
    eq(eventOutbox.calendarID, source.calendarID), eq(eventOutbox.externalCalendarLinkID, source.linkID), eq(eventOutbox.accountID, source.accountID),
    eq(eventOutbox.userID, actorID), eq(eventOutbox.actorID, actorID), eq(eventOutbox.status, "blocked"), eq(eventOutbox.action, "update"),
    source.seriesID ? or(eq(eventOutbox.eventID, source.eventID), sql`(${eventOutbox.payload}->'rsvp'->'graphOccurrence'->>'externalSeriesID' = ${source.seriesID}
      and ${eventOutbox.payload}->'rsvp'->'request'->>'scope' = 'series')`) : eq(eventOutbox.eventID, source.eventID),
  )).orderBy(eventOutbox.id).for("update");
  const held = rows.find(row => heldLateMail(row) && responseNeverStarted(row)), request = held?.payload.rsvp?.request;
  return held && { id: held.id, ...(request?.provider === "microsoft" && request.scope ? { scope: request.scope } : {}) };
}
