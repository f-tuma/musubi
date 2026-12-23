import { and, eq, lt } from "drizzle-orm";
import { db } from "..";
import { eventMutations, type EventMutationResult } from "../schema";
import type { DbTransaction } from "./calendars";
import { DuplicateEventMutationError, lockEventMutation } from "./event-outbox";

/** An explicitly keyed request. The fingerprint covers the operation, its target
 * and its whole validated body, so one key can only ever mean one change. */
export type EventMutation = { actorID: string; mutationID: string; fingerprint: string };

export class EventMutationKeyReusedError extends Error {
  constructor() {
    super("This Idempotency-Key already saved a different change. No changes were saved.");
    this.name = "EventMutationKeyReusedError";
  }
}

type SavedEvent = { id: string; revision: number; calendars: string[]; deletedAt: Date | null };

export async function getEventMutationReceipt(actorID: string, mutationID: string) {
  const [receipt] = await db.select().from(eventMutations)
    .where(and(eq(eventMutations.actorID, actorID), eq(eventMutations.mutationID, mutationID)));
  return receipt;
}

/** Call before any event lock. Requests with the same key run one after another,
 * and the later one aborts here instead of repeating or misjudging the change. */
export async function reserveKeyedEventMutation(tx: DbTransaction, mutation: EventMutation | undefined) {
  if (!mutation) return;
  await lockEventMutation(tx, mutation);
  const [saved] = await tx.select({ id: eventMutations.mutationID }).from(eventMutations)
    .where(and(eq(eventMutations.actorID, mutation.actorID), eq(eventMutations.mutationID, mutation.mutationID)));
  if (saved) throw new DuplicateEventMutationError();
}

/** Call in the transaction that saves the change: the receipt exists exactly
 * when the change does. A saved no-op is recorded too, its answer is as final. */
export async function recordEventMutation(
  tx: DbTransaction,
  mutation: EventMutation | undefined,
  event: SavedEvent,
  previousCalendars: string[],
) {
  if (!mutation) return;
  const result: EventMutationResult = {
    id: event.id,
    revision: event.revision,
    calendars: event.calendars,
    previousCalendars,
    removed: event.deletedAt !== null,
  };
  await tx.insert(eventMutations).values({ ...mutation, result });
}

export async function purgeEventMutations(before: Date) {
  await db.delete(eventMutations).where(lt(eventMutations.createdAt, before));
}
