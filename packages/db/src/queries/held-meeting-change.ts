import { and, eq, sql } from "drizzle-orm";
import { BadRequestError, EventSchema, type Event, type ProviderOrganizerRequest } from "@musubi/types";
import { eventOutbox, type externalEvents } from "../schema";
import type { DbTransaction } from "./calendars";
import { stoppedMicrosoftMeetingUpdate, type EventOutboxRow } from "./event-outbox";
import { goesWithNewerEdit } from "./outbox-sign-in";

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

/** Ends the held update in the transaction that saves the newer edit. */
export async function endHeldUpdateInTransaction(tx: DbTransaction, held: EventOutboxRow) {
  await tx.update(eventOutbox).set({ status: "not-needed", errorCode: "sent-with-newer-edit", updatedAt: new Date() }).where(eq(eventOutbox.id, held.id));
}
