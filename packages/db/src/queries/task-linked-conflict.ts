import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import type { DbTransaction } from "./calendars";
import { calendarTasks, externalTasks, taskOutbox, tasks } from "../schema";
import { appendTaskOutbox, prepareTaskOutboxInTransaction, taskOutboxSnapshot } from "./task-outbox";

/** A change a linked calendar found in conflict, when a pull reads that
 * calendar's copy. A linked calendar only copies the home and the task never
 * shows its pulls, so the copy just read is the version the task is sent
 * against again: the read is stored and the task as it is now replaces the
 * stopped change and every change behind it. Only a conflict found before
 * anything was written qualifies. Returns whether it applied the read. */
export async function resendLinkedTaskConflictInTransaction(tx: DbTransaction, read: {
  provider: string; calendarID: string; externalTaskID: string; etag: string | null; icalUid: string | null;
  scope?: { sourceID: string; accountID: string }; projection?: Record<string, unknown>;
}): Promise<boolean> {
  const { provider, calendarID, externalTaskID, etag, icalUid, scope, projection } = read;
  const [stopped] = await tx.select({ taskID: taskOutbox.taskID, mappingID: externalTasks.id }).from(taskOutbox)
    .innerJoin(tasks, eq(tasks.id, taskOutbox.taskID))
    .innerJoin(externalTasks, and(eq(externalTasks.taskID, taskOutbox.taskID), eq(externalTasks.calendarID, calendarID), eq(externalTasks.provider, provider),
      eq(externalTasks.externalTaskID, externalTaskID), scope ? eq(externalTasks.externalCalendarLinkID, scope.sourceID) : undefined))
    .where(and(eq(taskOutbox.provider, provider), eq(taskOutbox.calendarID, calendarID),
      scope ? eq(taskOutbox.externalCalendarLinkID, scope.sourceID) : undefined, scope ? eq(taskOutbox.accountID, scope.accountID) : undefined,
      eq(taskOutbox.status, "conflict"), eq(taskOutbox.errorCode, "task-provider-conflict"), eq(taskOutbox.uncertain, false),
      sql`${taskOutbox.resultRef} is null and ${taskOutbox.remoteSnapshot} is null and ${taskOutbox.leaseToken} is null`,
      sql`coalesce(${tasks.originCalendarID}, ${tasks.calendarID}) is distinct from ${calendarID}`)).limit(1);
  if (!stopped) return false;
  const [current] = await tx.select().from(tasks).where(eq(tasks.id, stopped.taskID)).for("update");
  const [mapping] = await tx.select().from(externalTasks).where(eq(externalTasks.id, stopped.mappingID)).for("update");
  if (!current || !mapping) return false;
  await tx.update(externalTasks).set({ etag, icalUid: icalUid ?? mapping.icalUid, projectionBaseline: projection ?? mapping.projectionBaseline })
    .where(eq(externalTasks.id, mapping.id));
  const links = (await tx.select({ calendarID: calendarTasks.calendarID }).from(calendarTasks).where(eq(calendarTasks.taskID, current.id))).map(link => link.calendarID);
  const snapshot = taskOutboxSnapshot(current, links);
  const action = current.deletedAt || !links.includes(calendarID) ? "delete" as const : "update" as const;
  await appendTaskOutbox(tx, snapshot, await prepareTaskOutboxInTransaction(tx, snapshot, [{ calendarID, action }],
    { actorID: current.creatorID, mutationID: randomUUID() }, undefined, action === "delete"));
  return true;
}
