import { and, eq, sql } from "drizzle-orm";
import { db } from "..";
import { externalTasks, taskOutbox, tasks } from "../schema";
import { deleteExternalTaskInTransaction, upsertExternalTaskInTransaction, type TaskSyncScope, type TaskValues } from "./external";

/** Why a discard cannot run. `stale`: the task or its delivery changed since
 * the user saw it. `no-calendar-version`: the calendar holds no copy of the
 * task to go back to. `unavailable`: the calendar could not be read. */
export class TaskDiscardError extends Error {
  constructor(readonly code: "stale" | "no-calendar-version" | "unavailable") { super(code); }
}

/** A change the person may discard: refused by the home calendar, or in
 * conflict with it before anything was written. */
export function discardableTaskChange(row: { status: string; errorCode: string | null; uncertain: boolean }) {
  return !row.uncertain && (row.status === "blocked" && row.errorCode === "task-recurrence-projection-unsupported"
    || row.status === "conflict" && row.errorCode === "task-provider-conflict");
}

/** The task's home calendar as it was just read, in the shape a pull applies. */
export type TaskDiscardRead = { provider: string; userID: string; calendarID: string; externalCalendarID: string; externalTaskID: string;
  values: TaskValues; etag: string | null; icalUid: string | null; scope: TaskSyncScope; projection?: Record<string, unknown>;
  /** The task at `expected.revision`, projected as the calendar stores it. */
  local: Record<string, unknown> };
/** The home calendar read, and the task found gone from it. */
export type TaskDiscardGone = { provider: string; calendarID: string; externalTaskID: string; scope: TaskSyncScope; gone: true };

/** Drops a change the home calendar refused or found in conflict, with every
 * change still waiting behind it, and takes the calendar's version through the
 * pull's own path, in one transaction: an edit committed in the meantime makes
 * the discard stale, and an edit after it starts from the calendar's version.
 * A deleted task comes back as the calendar holds it, since its delete is one
 * of the changes dropped; one the calendar no longer has is deleted, as a pull
 * that finds it gone deletes it. Nothing is written to the home calendar.
 * Returns the deliveries it queued for linked calendars. */
export async function discardRefusedTaskChange(taskID: string, operationID: string, expected: { revision: number; etag: string | null }, read: TaskDiscardRead | TaskDiscardGone) {
  return db.transaction(async tx => {
    const [task] = await tx.select({ revision: tasks.revision, home: sql<string | null>`coalesce(${tasks.originCalendarID}, ${tasks.calendarID})`, deletedAt: tasks.deletedAt })
      .from(tasks).where(eq(tasks.id, taskID)).for("update");
    if (!task || task.revision !== expected.revision || task.home !== read.calendarID) throw new TaskDiscardError("stale");
    const [refused] = await tx.select().from(taskOutbox).where(and(eq(taskOutbox.id, operationID), eq(taskOutbox.taskID, taskID))).for("update");
    if (!refused || refused.calendarID !== read.calendarID || refused.externalCalendarLinkID !== read.scope.sourceID || !discardableTaskChange(refused)) throw new TaskDiscardError("stale");
    if (refused.action === "create") throw new TaskDiscardError("no-calendar-version");
    const open = await tx.select().from(taskOutbox).where(and(eq(taskOutbox.taskID, taskID), eq(taskOutbox.externalCalendarLinkID, refused.externalCalendarLinkID),
      sql`${taskOutbox.status} not in ('completed', 'not-needed', 'cancelled')`)).for("update");
    // A change that may have reached the calendar, or is being sent, is not
    // ours to drop: its outcome decides first.
    if (open.some(row => row.uncertain || row.leaseToken || row.resultRef || row.remoteSnapshot || row.status === "attempting" || row.status === "unconfirmed")) throw new TaskDiscardError("stale");
    await tx.update(taskOutbox).set({ status: "not-needed", errorCode: refused.status === "conflict" ? "conflict-discarded" : "recurrence-discarded", updatedAt: new Date() })
      .where(and(eq(taskOutbox.taskID, taskID), eq(taskOutbox.externalCalendarLinkID, refused.externalCalendarLinkID),
        sql`${taskOutbox.status} not in ('completed', 'not-needed', 'cancelled')`));
    // A pull that took a newer version after this read wins over it.
    const [mapping] = await tx.select({ etag: externalTasks.etag }).from(externalTasks).where(and(eq(externalTasks.taskID, taskID),
      eq(externalTasks.calendarID, read.calendarID), eq(externalTasks.externalTaskID, read.externalTaskID), eq(externalTasks.externalCalendarLinkID, read.scope.sourceID))).for("update");
    if (!mapping || (mapping.etag !== expected.etag && ("gone" in read || mapping.etag !== read.etag))) throw new TaskDiscardError("stale");
    const ids = async () => (await tx.select({ id: taskOutbox.id }).from(taskOutbox).where(eq(taskOutbox.taskID, taskID))).map(row => row.id);
    const before = new Set(await ids());
    if ("gone" in read) await deleteExternalTaskInTransaction(tx, read);
    else if (!await upsertExternalTaskInTransaction(tx, { ...read, reread: { local: read.local } })) throw new TaskDiscardError("stale");
    // The calendar's version, sent on to the calendars the task is linked to.
    return (await ids()).filter(id => !before.has(id));
  });
}

/** The codes a change stops with once the calendar access it was captured
 * under changed: `task-source-changed` (an unpinned change), and for a
 * pinned change `delivery-source-changed` (before an attempt) and
 * `operation-source-changed` (at its acknowledgement). */
export const TASK_SOURCE_CHANGED_CODES: readonly string[] = ["task-source-changed", "delivery-source-changed", "operation-source-changed"];

/** A change that stopped where reading the calendar again cannot end it: its
 * write landed but matched no item Musubi holds for its calendar
 * (`acceptTaskOutboxDelivery`: another item, another calendar, another
 * access, or a predecessor it cannot prove), or the calendar access it was
 * captured under changed, whether or not it wrote. A CREATE is never one:
 * once dropped, a pull would import the task it may have written a second
 * time. */
export function discardsWithoutRead(row: { status: string; errorCode: string | null; uncertain: boolean; action: string }) {
  return row.action !== "create" && (row.uncertain && row.status === "conflict" && row.errorCode === "task-provider-conflict"
    || row.status === "blocked" && TASK_SOURCE_CHANGED_CODES.includes(row.errorCode ?? ""));
}

/** Drops such a change, with every change still waiting behind it for that
 * calendar, at the home or at a linked calendar. Nothing is read from or
 * written to the calendar and the task keeps what it shows: the change may
 * already be there. The dropped change is marked `unconfirmed-discarded`, so
 * the next pull at the home takes the calendar's version whole (a dropped
 * delete no longer holds the task deleted), and a later change is written
 * against the version the dropped one was made against (`taskDeliveryBase`). */
export async function discardUnconfirmedTaskChange(taskID: string, operationID: string, expectedRevision: number) {
  await db.transaction(async tx => {
    const [task] = await tx.select({ revision: tasks.revision }).from(tasks).where(eq(tasks.id, taskID)).for("update");
    if (!task || task.revision !== expectedRevision) throw new TaskDiscardError("stale");
    const [stopped] = await tx.select().from(taskOutbox).where(and(eq(taskOutbox.id, operationID), eq(taskOutbox.taskID, taskID))).for("update");
    if (!stopped || stopped.leaseToken || !discardsWithoutRead(stopped)) throw new TaskDiscardError("stale");
    const waiting = and(eq(taskOutbox.taskID, taskID), eq(taskOutbox.externalCalendarLinkID, stopped.externalCalendarLinkID),
      sql`${taskOutbox.status} not in ('completed', 'not-needed', 'cancelled')`);
    const open = await tx.select().from(taskOutbox).where(waiting).for("update");
    const order = (row: typeof stopped) => [row.revision, row.createdAt.getTime(), row.position];
    const earlier = (row: typeof stopped) => { const a = order(row), b = order(stopped); return (a[0]! - b[0]! || a[1]! - b[1]! || a[2]! - b[2]!) < 0; };
    // Only changes behind it that were never sent go with it: one that may
    // have reached the calendar, or is being sent, decides its outcome first.
    if (open.some(row => row.id !== stopped.id && (earlier(row) || row.uncertain || row.leaseToken || row.resultRef || row.remoteSnapshot
      || row.status === "attempting" || row.status === "unconfirmed"))) throw new TaskDiscardError("stale");
    const now = new Date();
    await tx.update(taskOutbox).set({ status: "not-needed", errorCode: "conflict-discarded", updatedAt: now }).where(and(waiting, sql`${taskOutbox.id} <> ${stopped.id}`));
    await tx.update(taskOutbox).set({ status: "not-needed", errorCode: "unconfirmed-discarded", updatedAt: now }).where(eq(taskOutbox.id, stopped.id));
  });
}
