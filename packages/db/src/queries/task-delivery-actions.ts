import { and, eq, sql } from "drizzle-orm";
import type { TaskDeliveryActionKind } from "@musubi/types";
import { calendarTasks, externalCalendars, externalTasks, tasks } from "../schema";
import type { DbTransaction } from "./calendars";
import { retryCannotEndTaskBlock, taskDeliveryStateRecorded, type TaskOutboxErrorCode } from "./task-delivery-codes";
import { assertTaskOutboxSourceInTransaction, type TaskOutboxRow } from "./task-outbox";
import { taskCalendarReadAllowed, taskHomeRehydrated } from "./tasks";

/** The calendar access a delivery row was captured under, as it is now:
 * unchanged; changed (another access revision, or a task read generation
 * retired since), while the calendar still takes and shows tasks;
 * unavailable (the source no longer takes tasks, or a CalDAV source can no
 * longer be read), so nothing is read or written there; or gone with its
 * calendar (disconnected or removed). */
export const TASK_DELIVERY_CAPTURES = ["current", "changed", "unavailable", "disconnected"] as const;
export type TaskDeliveryCapture = (typeof TASK_DELIVERY_CAPTURES)[number];

/** Everything about a stored delivery row that decides how it ends. */
export type TaskDeliveryFacts = {
  action: TaskOutboxRow["action"]; status: TaskOutboxRow["status"]; errorCode: TaskOutboxErrorCode | null; uncertain: boolean;
  /** The row holds what a read of the calendar observed. */
  snapshot: boolean;
  /** The calendar's address of the task is known: for a CREATE the address
   * its answer gave, else the copy Musubi holds for this calendar. */
  address: boolean;
  /** The row's calendar is the task's home. */
  home: boolean;
  /** The task, not deleted, is still in the row's calendar. */
  linked: boolean;
  capture: TaskDeliveryCapture;
  /** Musubi holds the task's own content: its home can be read, and the task
   * was not redacted since (`redactGoogleCalendarMirror`) or its home was read again
   * (`taskHomeRehydrated`). Only then is the task written out anew. */
  content: boolean;
  /** The row holds the dates the calendar has that its change was made
   * without (a refusal for unseen dates records them; one from before the
   * record has none). */
  unseenDates: boolean;
  /** The calendar addresses a task by its UID (CalDAV), so reading that
   * address settles an unconfirmed CREATE without the person. */
  addressedByUid: boolean;
};

/** States no writer stores, each with the writer rule that excludes it. */
export const TASK_DELIVERY_IMPOSSIBLE = {
  "unrecorded-state": "No writer stores this status with this code and certainty (TASK_DELIVERY_RECORDED_STATES).",
  "disconnect-stops-every-open-change": "Disconnecting a calendar stops each of its open changes as destination-disconnected, and nothing else records that code (removeCalendarTasksInTransaction).",
  "disconnect-removes-the-calendar": "A disconnected calendar is deleted from Musubi: its task links and copies go with it, and no task keeps it as home (removeCalendarInTransaction, ON DELETE CASCADE / SET NULL).",
  "unavailable-home-hides-content": "A home that no longer takes tasks or cannot be read hides the task's content (taskCalendarReadAllowed).",
} as const;
export type TaskDeliveryImpossibleRule = keyof typeof TASK_DELIVERY_IMPOSSIBLE;
export type TaskDeliveryWay =
  | { end: "settled" } | { end: "automatic" }
  | { end: "person"; actions: readonly [TaskDeliveryActionKind, ...TaskDeliveryActionKind[]] }
  | { end: "impossible"; rule: TaskDeliveryImpossibleRule };

const settled: readonly TaskOutboxRow["status"][] = ["completed", "not-needed", "cancelled"];
const person = (...actions: [TaskDeliveryActionKind, ...TaskDeliveryActionKind[]]): TaskDeliveryWay => ({ end: "person", actions });
const impossible = (rule: TaskDeliveryImpossibleRule): TaskDeliveryWay => ({ end: "impossible", rule });

/** The one rule for how a task delivery ends: by itself, or by the actions
 * offered to the person. The status, the server and both clients take the
 * actions from here; each server action checks this answer again on the row
 * it locked.
 * - A CREATE that may have written (uncertain, an address in its answer, or
 *   a conflict over its address) is removed, or sent again while the
 *   calendar takes tasks and Musubi holds the task's content; a CREATE that
 *   certainly never wrote is sent again when that can pass, else dropped:
 *   no copy can come back from the calendar.
 * - A change sent again only when it certainly never wrote, its access is
 *   unchanged and sending can pass.
 * - At the home, a certain refusal or conflict takes back the calendar's
 *   copy, read under the access the calendar has now (also after it
 *   changed), while the calendar can still be read.
 * - An edit refused for dates it was made without is applied with the
 *   recorded dates, or taken back or dropped as above.
 * - Every other stopped change is dropped without a request; the next read
 *   decides what the task shows. So is every change of a disconnected
 *   calendar, where nothing can be read or written again. */
export function taskDeliveryWay(facts: TaskDeliveryFacts): TaskDeliveryWay {
  const { action, status, errorCode, uncertain, capture } = facts;
  if (settled.includes(status)) return { end: "settled" };
  if (!taskDeliveryStateRecorded({ status, errorCode, uncertain })) return impossible("unrecorded-state");
  if ((capture === "disconnected") !== (errorCode === "destination-disconnected")) return impossible("disconnect-stops-every-open-change");
  if (capture === "disconnected" && (facts.linked || facts.home || action !== "create" && facts.address)) return impossible("disconnect-removes-the-calendar");
  if (facts.home && capture === "unavailable" && facts.content) return impossible("unavailable-home-hides-content");
  if (status === "pending" || status === "attempting" || status === "retry") return { end: "automatic" };
  if (status === "unconfirmed" && (action !== "create" || facts.addressedByUid)) return { end: "automatic" };
  if (capture === "disconnected") return person("drop");
  const sendable = !uncertain && (status === "not-written" || status === "blocked") && capture === "current" && !retryCannotEndTaskBlock(errorCode)
    && !["task-conditional-write-unsupported", "task-recurrence-projection-unsupported", "task-provider-conflict"].includes(errorCode ?? "");
  if (action === "create") {
    if (uncertain || facts.address || status === "conflict") return facts.linked && facts.content && capture !== "unavailable" ? person("remove", "resend") : person("remove");
    return sendable && facts.linked ? person("retry") : person("drop");
  }
  if (sendable && !facts.snapshot && (facts.linked || action === "delete")) return person("retry");
  // A repetition refusal is taken back only for a content change: a discarded
  // refused delete would stay a kept delete (`keptTaskDelete`), so it is dropped.
  const refusedDates = status === "blocked" && errorCode === "task-unseen-dates";
  const stopped = !uncertain && (status === "blocked" && (errorCode === "task-recurrence-projection-unsupported" || refusedDates) && action !== "delete"
    || status === "conflict" && errorCode === "task-provider-conflict");
  const back = facts.home && stopped && facts.address && capture !== "unavailable" && (facts.linked || action === "delete") ? "discard" : "drop";
  // An edit refused for dates it was made without is applied with exactly
  // the dates recorded, as sent under the same access to the same copy.
  if (refusedDates && action === "update" && !uncertain && facts.unseenDates && capture === "current" && facts.address && facts.linked && !facts.snapshot) return person("apply", back);
  return person(back);
}
export function taskDeliveryOffers(way: TaskDeliveryWay, action: TaskDeliveryActionKind) {
  return way.end === "person" && way.actions.includes(action);
}

/** The row's facts as stored now. `lock: false` only reads (the status);
 * a server action reads them with locks, in the transaction that acts. */
export async function taskDeliveryFactsInTransaction(tx: DbTransaction, row: TaskOutboxRow, { lock }: { lock: boolean }): Promise<TaskDeliveryFacts> {
  const [source] = await tx.select({ supportsTasks: externalCalendars.supportsTasks, role: externalCalendars.providerAccessRole }).from(externalCalendars)
    .where(and(eq(externalCalendars.id, row.externalCalendarLinkID), eq(externalCalendars.calendarID, row.calendarID), eq(externalCalendars.disabled, false)));
  const capture = !source ? "disconnected" : !source.supportsTasks || source.role?.startsWith("caldav:read=no;") ? "unavailable"
    : await assertTaskOutboxSourceInTransaction(tx, row, { allowDeletedTask: true, lock }) ? "current" : "changed";
  const [task] = await tx.select({ calendarID: tasks.calendarID, originCalendarID: tasks.originCalendarID, deletedAt: tasks.deletedAt,
    content: sql<boolean>`${tasks.originCalendarID} is not null and ${taskCalendarReadAllowed(tasks.originCalendarID)} and ${taskHomeRehydrated(tasks.id)}`.mapWith(Boolean) })
    .from(tasks).where(eq(tasks.id, row.taskID));
  const payloadHome = row.payload.task.originCalendarID ?? row.payload.task.calendarID;
  const [link] = task && !task.deletedAt ? await tx.select({ calendarID: calendarTasks.calendarID }).from(calendarTasks)
    .where(and(eq(calendarTasks.taskID, row.taskID), eq(calendarTasks.calendarID, row.calendarID))) : [];
  const [mapping] = row.action === "create" ? [] : await tx.select({ id: externalTasks.id }).from(externalTasks).where(and(eq(externalTasks.taskID, row.taskID),
    eq(externalTasks.calendarID, row.calendarID), eq(externalTasks.externalCalendarLinkID, row.externalCalendarLinkID)));
  return { action: row.action, status: row.status, errorCode: row.errorCode, uncertain: row.uncertain, snapshot: row.remoteSnapshot !== null,
    address: row.action === "create" ? Boolean(row.resultRef?.externalTaskId) : Boolean(mapping),
    home: row.calendarID === (task ? task.originCalendarID ?? task.calendarID : payloadHome), linked: Boolean(link), capture,
    content: Boolean(task?.content), unseenDates: typeof row.payload.unseenDates === "string", addressedByUid: row.provider === "caldav" };
}
export async function taskDeliveryWayInTransaction(tx: DbTransaction, row: TaskOutboxRow, options: { lock: boolean }) {
  return taskDeliveryWay(await taskDeliveryFactsInTransaction(tx, row, options));
}
