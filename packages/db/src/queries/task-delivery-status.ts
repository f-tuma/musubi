import { and, asc, desc, eq, gt, inArray, or, sql } from "drizzle-orm";
import { NotFoundError, isSyncOperationBlockCode, type TaskDelivery, type TaskDeliveryField, type TaskDeliveryInbox, type TaskDeliveryTarget } from "@musubi/types";
import { db } from "..";
import { calendars, calendarMembers, externalCalendars, taskOutbox, tasks } from "../schema";
import { lockCalendarLifecycle } from "./calendar-lifecycle";
import { assertTaskOutboxSourceInTransaction } from "./task-outbox";
import { discardsWithoutRead } from "./task-discard";
import { createAwaitsChoice } from "./task-create-unconfirmed";
import { taskReadableMembership } from "./tasks";

const unresolved = () => sql`${taskOutbox.status} not in ('completed', 'not-needed', 'cancelled')`;

/** `task-version-unavailable` is no permission question: Musubi held no
 * calendar version to write against, which the next pull brings, so the
 * change fails like any other and can be sent again. */
function deliveryIssue(status: TaskDeliveryTarget["status"], code: string | null, uncertain = false): TaskDeliveryTarget["issue"] {
  if (uncertain) return "unconfirmed";
  if (["completed", "not-needed", "pending", "attempting"].includes(status)) return null;
  if (status === "conflict" || code === "task-provider-conflict") return "conflict";
  if (status === "unconfirmed") return "unconfirmed";
  if (isSyncOperationBlockCode(code)) return "recovery-unavailable";
  if (code?.includes("reconnect")) return "reconnect-required";
  if (code === "task-source-read-only" || code === "provider-write-denied") return "write-denied";
  if (code === "task-conditional-write-unsupported" || code === "task-recurrence-projection-unsupported") return "write-unsupported";
  if (code === "task-unseen-dates") return null;
  if (status === "cancelled" || code === "destination-unavailable" || code === "destination-disconnected") return "destination-unavailable";
  if (code === "task-projection-unavailable") return "recovery-unavailable";
  return "delivery-failed";
}

/** The dates of CalDAV recurrence lines (`RDATE:20261025T160000Z,…`) as ISO
 * dates or UTC date-times; a value that is neither stays as written. */
function datesOf(recurrence: string) {
  return recurrence.split("\n").flatMap(line => line.slice(line.indexOf(":") + 1).split(",")).filter(Boolean).map(value => {
    const date = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z?))?$/.exec(value);
    return !date ? value : date[4] === undefined ? `${date[1]}-${date[2]}-${date[3]}` : `${date[1]}-${date[2]}-${date[3]}T${date[4]}:${date[5]}:${date[6]}${date[7]}`;
  });
}

/** A provider projection's keys (CalDAV, Google Tasks, Microsoft To Do) as
 * the fields the user knows; the sequence number is no field of theirs. */
const deliveryField: Record<string, TaskDeliveryField[]> = {
  title: ["title"], description: ["notes"], notes: ["notes"], body: ["notes"], status: ["status"], completedAt: ["status"], percentComplete: ["status"],
  start: ["start"], startDateTime: ["start"], due: ["due"], dueDateTime: ["due"], isAllDay: ["all-day"], priority: ["priority"], importance: ["priority"],
  recurrence: ["repetition"], relatedTo: ["related-task"], url: ["link"], sequence: [],
};

/** One delivery row as the status shows it to the person. */
export type TaskDeliveryRow = Omit<TaskDeliveryTarget, "issue" | "reason" | "discardDrops" | "discardUnconfirmed" | "createUnconfirmed" | "unseenDates"> & {
  targetID: string; errorCode: string | null; uncertain: boolean; secondary: boolean;
  /** The dates a refused repetition edit would remove, as stored. */
  unseenDates: string | null;
  /** The keys of the row's provider patch, and what every open change of
   * its calendar edited (null when one of them predates the record). */
  patchKeys: string[] | null; editedKeys: string[] | null };
/** The target the status shows for a calendar: `shown`, its first open
 * change (or its newest one when none is open), and `last`, its newest. */
export function toTaskDeliveryTarget(shown: TaskDeliveryRow, last: TaskDeliveryRow): TaskDeliveryTarget {
  const { targetID: _targetID, errorCode, uncertain, secondary, patchKeys: _patchKeys, editedKeys: _editedKeys, unseenDates, ...display } = shown;
  const unseen = display.status === "blocked" && !uncertain && errorCode === "task-unseen-dates" && unseenDates !== null;
  const refused = unseen || display.status === "blocked" && !uncertain && errorCode === "task-recurrence-projection-unsupported";
  // The newest waiting change carries the whole task, so its difference
  // from what the calendar confirmed is everything a discard drops; of
  // that, the dialog names what the waiting changes edited, not a
  // value a pull brought in meanwhile.
  const edited = last.editedKeys && new Set(last.editedKeys);
  const keys = (last.patchKeys ?? []).filter(key => !edited || edited.has(key)), known = keys.every(key => Object.prototype.hasOwnProperty.call(deliveryField, key));
  const conflict = display.status === "conflict" && !uncertain && errorCode === "task-provider-conflict";
  // A change that reading the calendar again cannot end: discarded
  // without a read, at the home and at a linked calendar alike.
  const withoutRead = discardsWithoutRead({ ...display, errorCode, uncertain });
  const createChoice = createAwaitsChoice({ ...display, errorCode, uncertain });
  const discardDrops = (refused || conflict) && !secondary && display.action !== "create"
    ? known ? [...new Set(keys.flatMap(key => deliveryField[key]!))] : null : undefined;
  return { ...display, issue: deliveryIssue(display.status, errorCode, uncertain),
    reason: unseen ? "unseen-dates" as const : refused ? secondary ? "linked-recurrence-unsupported" as const : "recurrence-unsupported" as const : null,
    ...(unseen && unseenDates !== null ? { unseenDates: datesOf(unseenDates) } : {}), ...(discardDrops !== undefined ? { discardDrops } : {}), ...(withoutRead ? { discardUnconfirmed: true as const } : {}),
    ...(createChoice ? { createUnconfirmed: secondary ? "linked" as const : "home" as const } : {}) };
}

/** One authorized snapshot. Only current readable links expose shared receipts;
 * a connection owner may retain their own unlink/delete evidence. Remote IDs,
 * accepted payloads and provider error details never enter this DTO. */
export async function getTaskDeliveryStatus(userID: string, taskID: string): Promise<TaskDelivery> {
  return db.transaction(async (tx) => {
    const visible = taskReadableMembership(userID, tasks.id);
    // A deleted task keeps its revision: a discard of its delete brings it back.
    const [task] = await tx.select({ revision: tasks.revision, deletedAt: tasks.deletedAt }).from(tasks)
      .where(and(eq(tasks.id, taskID), visible));
    const currentSource = and(eq(externalCalendars.id, taskOutbox.externalCalendarLinkID),
      eq(externalCalendars.calendarID, taskOutbox.calendarID), eq(externalCalendars.provider, taskOutbox.provider),
      eq(externalCalendars.userID, taskOutbox.userID), eq(externalCalendars.accountID, taskOutbox.accountID),
      eq(externalCalendars.externalCalendarID, taskOutbox.externalCalendarID), eq(externalCalendars.disabled, false));
    const receipts = (blockers: boolean) => tx.selectDistinctOn([taskOutbox.externalCalendarLinkID], {
      targetID: taskOutbox.externalCalendarLinkID, operationId: taskOutbox.id,
      calendarId: taskOutbox.calendarID,
      calendarName: sql<string | null>`case when ${externalCalendars.id} is not null and ${taskReadableMembership(userID, taskOutbox.taskID, taskOutbox.calendarID)}
        then ${calendars.name} else null end`,
      provider: taskOutbox.provider, action: taskOutbox.action, status: taskOutbox.status,
      revision: taskOutbox.revision, owned: sql<boolean>`${taskOutbox.userID} = ${userID}`,
      updatedAt: taskOutbox.updatedAt, errorCode: taskOutbox.errorCode, uncertain: taskOutbox.uncertain,
      patchKeys: sql<string[] | null>`(select array_agg(key order by key) from jsonb_object_keys(case when jsonb_typeof(${taskOutbox.payload}->'providerProjection'->'patch') = 'object'
        then ${taskOutbox.payload}->'providerProjection'->'patch' else '{}'::jsonb end) key)`,
      // What every open change of this calendar edited; null when one of
      // them predates the record.
      editedKeys: sql<string[] | null>`(select case when bool_and(coalesce(jsonb_typeof(waiting.payload->'providerProjection'->'edited') = 'array', false))
        then coalesce(array_agg(distinct edited.key) filter (where edited.key is not null), '{}') end
        from task_outbox waiting left join lateral jsonb_array_elements_text(case when jsonb_typeof(waiting.payload->'providerProjection'->'edited') = 'array'
          then waiting.payload->'providerProjection'->'edited' else '[]'::jsonb end) edited(key) on true
        where waiting.task_id = ${taskOutbox.taskID} and waiting.external_calendar_link_id = ${taskOutbox.externalCalendarLinkID}
          and waiting.status not in ('completed', 'not-needed', 'cancelled'))`,
      unseenDates: sql<string | null>`${taskOutbox.payload}->>'unseenDates'`,
      secondary: sql<boolean>`coalesce(${taskOutbox.payload}->'task'->>'originCalendarID', ${taskOutbox.payload}->'task'->>'calendarID') is distinct from ${taskOutbox.calendarID}::text`,
    }).from(taskOutbox).leftJoin(externalCalendars, currentSource)
      .leftJoin(calendars, eq(calendars.id, externalCalendars.calendarID))
      .where(and(eq(taskOutbox.taskID, taskID), or(eq(taskOutbox.userID, userID), and(
        sql`${externalCalendars.id} is not null`, taskReadableMembership(userID, taskOutbox.taskID, taskOutbox.calendarID),
        sql`exists (select 1 from tasks current_task where current_task.id = ${taskOutbox.taskID} and current_task.deleted_at is null)`)),
        blockers ? unresolved() : undefined))
      .orderBy(taskOutbox.externalCalendarLinkID, ...(blockers
        ? [asc(taskOutbox.revision), asc(taskOutbox.createdAt), asc(taskOutbox.position), asc(taskOutbox.id)]
        : [desc(taskOutbox.revision), desc(taskOutbox.createdAt), desc(taskOutbox.position), desc(taskOutbox.id)]));
    const latest = await receipts(false);
    if ((!task || task.deletedAt) && !latest.length) throw new NotFoundError("Task not found.");
    const blockers = new Map((await receipts(true)).map((row) => [row.targetID, row]));
    return { taskId: taskID, localRevision: task?.revision ?? null,
      targets: latest.map((last) => toTaskDeliveryTarget(blockers.get(last.targetID) ?? last, last))
        .sort((a, b) => a.calendarId.localeCompare(b.calendarId)) };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}

/** UUID keyset pagination is stable across retry timestamps. Titles are resolved
 * from current authorization, never from retained private delivery snapshots. */
export async function getTaskDeliveryInbox(userID: string, cursor?: string): Promise<TaskDeliveryInbox> {
  const pageSize = 25;
  const rows = await db.selectDistinctOn([taskOutbox.taskID], {
    taskId: taskOutbox.taskID,
    savedTitle: sql<string>`coalesce((select current_task.title from tasks current_task
      where current_task.id = task_outbox.task_id and current_task.deleted_at is null
      and ${taskReadableMembership(userID, sql`current_task.id`)}), 'Task')`,
  }).from(taskOutbox).where(and(eq(taskOutbox.userID, userID), cursor ? gt(taskOutbox.taskID, cursor) : undefined,
    or(unresolved(), and(eq(taskOutbox.status, "cancelled"), sql`not exists (
      select 1 from task_outbox newer where newer.task_id = task_outbox.task_id
        and newer.external_calendar_link_id = task_outbox.external_calendar_link_id
        and (newer.revision, newer.created_at, newer.position, newer.id) >
          (task_outbox.revision, task_outbox.created_at, task_outbox.position, task_outbox.id))`))))
    .orderBy(taskOutbox.taskID, desc(taskOutbox.revision), desc(taskOutbox.createdAt), asc(taskOutbox.id)).limit(pageSize + 1);
  const items = rows.slice(0, pageSize);
  return { items, nextCursor: rows.length > pageSize ? items[items.length - 1].taskId : null };
}

export class TaskDeliveryRetryError extends Error {
  readonly code = "task-delivery-retry-unavailable";
  constructor() { super("Delivery cannot be retried in its current state. Refresh its status."); }
}

/** A change the person may send again: proven not written, and not stopped
 * by the calendar's refusal of this very change. */
export function taskDeliveryRetryAllowed(row: { uncertain: boolean; remoteSnapshot: unknown; status: string; errorCode: string | null }) {
  return !row.uncertain && !row.remoteSnapshot && ["not-written", "blocked", "retry"].includes(row.status)
    && !["task-conditional-write-unsupported", "task-recurrence-projection-unsupported", "task-provider-conflict"].includes(row.errorCode ?? "");
}

/** Re-admit only a proven not-written operation. In particular an uncertain
 * CREATE can never be turned into a second remote task by clicking Retry. */
export async function requestTaskDeliveryRetry(userID: string, taskID: string, operationID: string) {
  return db.transaction(async (tx) => {
    const owned = and(eq(taskOutbox.id, operationID), eq(taskOutbox.taskID, taskID), eq(taskOutbox.userID, userID));
    const [address] = await tx.select({ calendarID: taskOutbox.calendarID }).from(taskOutbox).where(owned);
    if (!address) throw new NotFoundError("Delivery operation not found.");
    await lockCalendarLifecycle(tx, [address.calendarID], "shared");
    await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, taskID)).for("update");
    const [row] = await tx.select().from(taskOutbox).where(owned).for("update");
    if (!row) throw new NotFoundError("Delivery operation not found.");
    const [member] = await tx.select({ id: calendarMembers.userID }).from(calendarMembers)
      .where(and(eq(calendarMembers.calendarID, row.calendarID), eq(calendarMembers.userID, userID),
        inArray(calendarMembers.role, ["owner", "editor"]))).for("share");
    // Applying an edit refused for dates it was made without replaces exactly
    // the dates the person was shown.
    const apply = row.errorCode === "task-unseen-dates" && typeof row.payload.unseenDates === "string";
    if (!member || !taskDeliveryRetryAllowed(row) || !await assertTaskOutboxSourceInTransaction(tx, row)) throw new TaskDeliveryRetryError();
    if (row.predecessorID) {
      const [previous] = await tx.select({ status: taskOutbox.status }).from(taskOutbox).where(eq(taskOutbox.id, row.predecessorID));
      if (!previous || !["completed", "not-needed"].includes(previous.status)) throw new TaskDeliveryRetryError();
    }
    // A refusal for unseen dates is no provider failure: no backoff holds it.
    await tx.update(taskOutbox).set({ status: "retry", updatedAt: new Date(),
      ...(apply ? { payload: { ...row.payload, replaceUnseenDates: row.payload.unseenDates }, nextAttemptAt: sql`clock_timestamp()` }
        : { nextAttemptAt: sql`greatest(${taskOutbox.nextAttemptAt}, clock_timestamp())` }) }).where(eq(taskOutbox.id, operationID));
    return operationID;
  });
}
