import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import type { DbTransaction } from "./calendars";
import { db } from "..";
import { calendarTasks, taskOutbox, tasks } from "../schema";
import { TaskDiscardError } from "./task-discard";
import { taskDeliveryFactsInTransaction, taskDeliveryOffers, taskDeliveryWay, taskDeliveryWayInTransaction } from "./task-delivery-actions";
import { appendTaskOutbox, prepareTaskOutboxInTransaction, taskOutboxSnapshot } from "./task-outbox";

const open = sql`${taskOutbox.status} not in ('completed', 'not-needed', 'cancelled')`;

/** Before a delete for a calendar: ends each CREATE there whose way out
 * offers Remove (`taskDeliveryWay`: it may have written the task), or Drop
 * or Retry (it certainly never wrote, so the delete leaves nothing to send),
 * with every change behind it, so the delete never waits on it. Returns the address the
 * CREATE's answer gave, if any: the delete is then written there, since a
 * task left at a known address would come back at the next pull. Without an
 * address nothing is sent; a task the CREATE did write comes back once, at
 * the next pull (`upsertExternalTask` imports it while no CREATE waits). A
 * CREATE being sent decides its outcome first. */
export async function endCreatesAwaitingChoiceInTransaction(tx: DbTransaction, taskID: string, externalCalendarLinkID: string) {
  const waiting = await tx.select().from(taskOutbox).where(and(eq(taskOutbox.taskID, taskID),
    eq(taskOutbox.externalCalendarLinkID, externalCalendarLinkID), open)).for("update");
  const removed: typeof waiting = [];
  for (const row of waiting) {
    const way = row.leaseToken ? null : await taskDeliveryWayInTransaction(tx, row, { lock: true });
    if (way && (taskDeliveryOffers(way, "remove") || row.action === "create" && (taskDeliveryOffers(way, "drop") || taskDeliveryOffers(way, "retry")))) removed.push(row);
  }
  if (!removed.length) return null;
  await tx.update(taskOutbox).set({ status: "not-needed", errorCode: "unconfirmed-create-removed", updatedAt: new Date() })
    .where(and(eq(taskOutbox.taskID, taskID), eq(taskOutbox.externalCalendarLinkID, externalCalendarLinkID), open));
  return removed.find(row => row.resultRef?.externalTaskId)?.resultRef ?? null;
}

/** Remove for a CREATE whose task is no longer in its calendar in Musubi
 * (deleted, or unlinked from it while the CREATE was being sent): the task
 * stays as it is, the CREATE ends, and a delete goes to the address its
 * answer gave. With the task still there, Remove is an ordinary delete or
 * unlink, which ends the CREATE the same way. Returns the queued delete. */
export async function removeUnlinkedTaskCreate(taskID: string, operationID: string, expectedRevision: number, actorID: string) {
  return db.transaction(async tx => {
    const [current] = await tx.select().from(tasks).where(eq(tasks.id, taskID)).for("update");
    if (!current || current.revision !== expectedRevision) throw new TaskDiscardError("stale");
    const [stopped] = await tx.select().from(taskOutbox).where(and(eq(taskOutbox.id, operationID), eq(taskOutbox.taskID, taskID))).for("update");
    if (!stopped || stopped.leaseToken) throw new TaskDiscardError("stale");
    const facts = await taskDeliveryFactsInTransaction(tx, stopped, { lock: true });
    if (facts.linked || !taskDeliveryOffers(taskDeliveryWay(facts), "remove")) throw new TaskDiscardError("stale");
    const links = (await tx.select({ calendarID: calendarTasks.calendarID }).from(calendarTasks).where(eq(calendarTasks.taskID, taskID))).map(link => link.calendarID);
    const snapshot = taskOutboxSnapshot(current, links);
    const intents = await prepareTaskOutboxInTransaction(tx, snapshot, [{ calendarID: stopped.calendarID, action: "delete" }], { actorID, mutationID: randomUUID() }, undefined, true);
    await appendTaskOutbox(tx, snapshot, intents);
    return intents.map(intent => intent.id);
  });
}

/** Sends a CREATE again when its way out offers it (`taskDeliveryWay`): it and every change
 * behind it end, and the task as it is now is queued as a new CREATE under
 * the calendar access of today. If the first CREATE did land, the calendar
 * then holds the task twice; the person was told so before choosing this.
 * Returns the new operation, for an immediate delivery. */
export async function resendUnconfirmedTaskCreate(taskID: string, operationID: string, expectedRevision: number, actorID: string) {
  return db.transaction(async tx => {
    const [current] = await tx.select().from(tasks).where(eq(tasks.id, taskID)).for("update");
    if (!current || current.deletedAt || current.revision !== expectedRevision) throw new TaskDiscardError("stale");
    const [stopped] = await tx.select().from(taskOutbox).where(and(eq(taskOutbox.id, operationID), eq(taskOutbox.taskID, taskID))).for("update");
    if (!stopped || stopped.leaseToken || !taskDeliveryOffers(await taskDeliveryWayInTransaction(tx, stopped, { lock: true }), "resend")) throw new TaskDiscardError("stale");
    const links = (await tx.select({ calendarID: calendarTasks.calendarID }).from(calendarTasks).where(eq(calendarTasks.taskID, taskID))).map(link => link.calendarID);
    if (!links.includes(stopped.calendarID)) throw new TaskDiscardError("stale");
    await tx.update(taskOutbox).set({ status: "cancelled", errorCode: "unconfirmed-create-resent", updatedAt: new Date() })
      .where(and(eq(taskOutbox.taskID, taskID), eq(taskOutbox.externalCalendarLinkID, stopped.externalCalendarLinkID), open));
    const snapshot = taskOutboxSnapshot(current, links);
    const intents = await prepareTaskOutboxInTransaction(tx, snapshot, [{ calendarID: stopped.calendarID, action: "update" }], { actorID, mutationID: randomUUID() });
    if (intents.length !== 1 || intents[0]!.action !== "create") throw new TaskDiscardError("stale");
    await appendTaskOutbox(tx, snapshot, intents);
    return intents[0]!.id;
  });
}
