import { createHash, randomUUID } from "node:crypto";
import type { Request, Response } from "express";
import {
  DuplicateEventMutationError,
  getEventMutationReceipt,
  getEventSnapshot,
  getUserRoleForCalendar,
  type EventMutation,
} from "@musubi/db";
import type { Event } from "@musubi/types";
import { requireUUID } from "../request_validation";

/** Optional transport identity for an explicit retry. A request without the
 * header gets a fresh identity, no receipt, and only its revision CAS guard. */
export function eventMutationIdentity(req: Request) {
  const supplied = req.get("Idempotency-Key");
  return {
    actorID: req.user!.id,
    mutationID:
      supplied === undefined
        ? randomUUID()
        : requireUUID(supplied, "Idempotency-Key"),
  };
}

/** The calendars among these that the person is not in. */
export async function calendarsHiddenFrom(userID: string, calendarIDs: string[]) {
  const roles = await Promise.all(calendarIDs.map((id) => getUserRoleForCalendar(userID, id)));
  return calendarIDs.filter((_id, index) => !roles[index]);
}

/** The event as this person may see it: it names no calendar they are not in. */
export async function eventShownTo<T extends Event>(userID: string, event: T): Promise<T> {
  const hidden = await calendarsHiddenFrom(userID, event.calendars);
  return { ...event, calendars: event.calendars.filter((id) => !hidden.includes(id)) };
}

/** The write was checked against a revision the event no longer has. */
export class EventRevisionConflict extends Error {
  constructor(readonly current: Event) {
    super("This event changed after editing began.");
    this.name = "EventRevisionConflict";
  }
}

export async function sendEventConflict(res: Response, actorID: string, latest: Event) {
  const current = await eventShownTo(actorID, latest);
  return res.status(409).json({
    error: "This event changed after editing began. Your draft was kept. Refresh and reconcile before saving again.",
    code: "event-revision-conflict",
    localCommitted: false,
    current,
    currentRevision: current.revision,
  });
}

/** `keyed` is present only when the client named the key: it earns a receipt. */
export type EventWriteIdentity = ReturnType<typeof eventMutationIdentity> & { keyed?: EventMutation };

type Operation = "update" | "time" | "remove" | "link" | "fork";

/** Answer a repeated key from its receipt. The event is read as it is now, so
 * its revision may be newer than the saved one but never older, and it is shown
 * only to someone who may still see it. A deleted event and one the actor can no
 * longer read get the same answer, which only their own receipt can earn.
 * False when the key saved nothing yet. */
async function sendReplay(res: Response, mutation: EventMutation, operation: Operation) {
  const receipt = await getEventMutationReceipt(mutation.actorID, mutation.mutationID);
  if (!receipt) return false;
  if (receipt.fingerprint !== mutation.fingerprint)
    throw new DuplicateEventMutationError();
  const { id, revision, calendars, previousCalendars, removed } = receipt.result;
  const current = await getEventSnapshot(id);
  const unchanged = current?.revision === revision;
  const readable = current && await isMemberOfAny(mutation.actorID, [
    ...current.calendars,
    ...(current.originCalendarID ? [current.originCalendarID] : []),
    // Removing an event takes away the link that made its own answer readable.
    ...(unchanged ? previousCalendars : []),
  ]);
  res.setHeader("Cache-Control", "private, no-store");
  if (operation === "remove") {
    res.json({ id, revision, calendars, removed, ...(readable ? { event: current } : {}) });
    return true;
  }
  if (!readable || current.deletedAt) res.status(409).json({
    error: "Your change was saved, but this event is no longer available.",
    code: "event-mutation-no-longer-active",
    localCommitted: true,
  });
  else res.status(operation === "fork" ? 201 : 200).json(await eventShownTo(mutation.actorID, current));
  return true;
}

async function isMemberOfAny(userID: string, calendarIDs: string[]) {
  for (const id of new Set(calendarIDs))
    if (await getUserRoleForCalendar(userID, id)) return true;
  return false;
}

/** Run one event write at most once per Idempotency-Key.
 *
 * The receipt is looked up before the write, because a repeat no longer matches
 * its own expected revision. It is looked up again when the write fails: a
 * request with the same key may have committed while this one was being checked,
 * and then the failure is only the echo of that success. */
export async function runEventWrite(
  req: Request,
  res: Response,
  { operation, eventID, request }: { operation: Operation; eventID: string; request: unknown },
  write: (identity: EventWriteIdentity) => Promise<unknown>,
) {
  const identity = eventMutationIdentity(req);
  const keyed = req.get("Idempotency-Key") === undefined ? undefined : {
    ...identity,
    fingerprint: createHash("sha256")
      .update(JSON.stringify({ operation, eventID: eventID.toLowerCase(), request }))
      .digest("hex"),
  };
  if (keyed && await sendReplay(res, keyed, operation)) return;
  try {
    await write({ ...identity, keyed });
  } catch (error) {
    if (keyed && await sendReplay(res, keyed, operation)) return;
    if (error instanceof EventRevisionConflict) return void await sendEventConflict(res, identity.actorID, error.current);
    throw error;
  }
}
