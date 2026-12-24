import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import type { DbTransaction } from "./calendars";
import { db } from "..";
import { calendarTasks, taskOutbox, tasks } from "../schema";
import { TaskDiscardError } from "./task-discard";
import { retryCannotEndTaskBlock } from "./task-delivery-codes";
import { appendTaskOutbox, prepareTaskOutboxInTransaction, taskOutboxSnapshot } from "./task-outbox";

/** A CREATE that may have written the task but that delivery cannot end by
 * itself. A CalDAV task lives at an address made from its UID, so reading
 * that address ends an unconfirmed CREATE there: found, it is done; absent,
 * it is sent again. Google Tasks and To Do give a task its address only in
 * the answer, so without a certain match nothing is sent automatically, and
 * neither is anything after the calendar access changed or the write matched
 * no item. The person then removes the task from Musubi or sends it again.
 * So too for a CREATE that was never sent but that sending again cannot end
 * (`retryCannotEndTaskBlock`), or that found the task's address taken: no
 * edit replaces it, as only a refused repetition is replaced. */
export function createAwaitsChoice(row: { action: string; uncertain: boolean; status: string; provider: string; errorCode: string | null }) {
  if (row.action !== "create") return false;
  if (row.uncertain) return row.status === "blocked" || row.status === "conflict" || row.status === "unconfirmed" && row.provider !== "caldav";
  return row.status === "conflict" || row.status === "blocked" && retryCannotEndTaskBlock(row.errorCode);
}

const open = sql`${taskOutbox.status} not in ('completed', 'not-needed', 'cancelled')`;

/** Before a delete for a calendar: ends each such CREATE there, with every
 * change behind it, so the delete never waits on it. Nothing is read from or
 * written to the calendar. A task the CREATE did write there comes back
 * once, at the next pull (`upsertExternalTask` imports it while no CREATE
 * waits). A CREATE being sent decides its outcome first. */
export async function endCreatesAwaitingChoiceInTransaction(tx: DbTransaction, taskID: string, externalCalendarLinkID: string) {
  const waiting = await tx.select().from(taskOutbox).where(and(eq(taskOutbox.taskID, taskID),
    eq(taskOutbox.externalCalendarLinkID, externalCalendarLinkID), open)).for("update");
  if (!waiting.some(row => createAwaitsChoice(row) && !row.leaseToken)) return;
  await tx.update(taskOutbox).set({ status: "not-needed", errorCode: "unconfirmed-create-removed", updatedAt: new Date() })
    .where(and(eq(taskOutbox.taskID, taskID), eq(taskOutbox.externalCalendarLinkID, externalCalendarLinkID), open));
}

/** Sends a CREATE that awaits the person's choice again: it and every change
 * behind it end, and the task as it is now is queued as a new CREATE under
 * the calendar access of today. If the first CREATE did land, the calendar
 * then holds the task twice; the person was told so before choosing this.
 * Returns the new operation, for an immediate delivery. */
export async function resendUnconfirmedTaskCreate(taskID: string, operationID: string, expectedRevision: number, actorID: string) {
  return db.transaction(async tx => {
    const [current] = await tx.select().from(tasks).where(eq(tasks.id, taskID)).for("update");
    if (!current || current.deletedAt || current.revision !== expectedRevision) throw new TaskDiscardError("stale");
    const [stopped] = await tx.select().from(taskOutbox).where(and(eq(taskOutbox.id, operationID), eq(taskOutbox.taskID, taskID))).for("update");
    if (!stopped || stopped.leaseToken || !createAwaitsChoice(stopped)) throw new TaskDiscardError("stale");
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
