import { and, eq, sql } from "drizzle-orm";
import { db } from "..";
import { externalTasks, taskOutbox, tasks } from "../schema";
import { upsertExternalTaskInTransaction, type TaskSyncScope, type TaskValues } from "./external";

/** Why a discard cannot run. `stale`: the task or its delivery changed since
 * the user saw it. `no-calendar-version`: the calendar holds no copy of the
 * task to go back to. */
export class TaskDiscardError extends Error {
  constructor(readonly code: "stale" | "no-calendar-version" | "gone" | "unavailable") { super(code); }
}

/** A change the person may discard: refused by the home calendar, or in
 * conflict with it before anything was written. */
export function discardableTaskChange(row: { status: string; errorCode: string | null; uncertain: boolean }) {
  return !row.uncertain && (row.status === "blocked" && (row.errorCode === "task-recurrence-projection-unsupported" || row.errorCode === "task-unseen-dates")
    || row.status === "conflict" && row.errorCode === "task-provider-conflict");
}

/** The task's home calendar as it was just read, in the shape a pull applies. */
export type TaskDiscardRead = { provider: string; userID: string; calendarID: string; externalCalendarID: string; externalTaskID: string;
  values: TaskValues; etag: string | null; icalUid: string | null; scope: TaskSyncScope; projection?: Record<string, unknown>;
  /** The task at `expected.revision`, projected as the calendar stores it. */
  local: Record<string, unknown> };

/** Drops a change the home calendar refused or found in conflict, with every
 * change still waiting behind it, and takes the calendar's version through the
 * pull's own path, in one transaction: an edit committed in the meantime makes
 * the discard stale, and an edit after it starts from the calendar's version.
 * A deleted task comes back as the calendar holds it, since its delete is one
 * of the changes dropped. Nothing is written to the home calendar. Returns the
 * deliveries it queued for linked calendars. */
export async function discardRefusedTaskChange(taskID: string, operationID: string, expected: { revision: number; etag: string | null }, read: TaskDiscardRead) {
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
    if (!mapping || (mapping.etag !== expected.etag && mapping.etag !== read.etag)) throw new TaskDiscardError("stale");
    const ids = async () => (await tx.select({ id: taskOutbox.id }).from(taskOutbox).where(eq(taskOutbox.taskID, taskID))).map(row => row.id);
    const before = new Set(await ids());
    if (!await upsertExternalTaskInTransaction(tx, { ...read, reread: { local: read.local } })) throw new TaskDiscardError("stale");
    // The calendar's version, sent on to the calendars the task is linked to.
    return (await ids()).filter(id => !before.has(id));
  });
}
