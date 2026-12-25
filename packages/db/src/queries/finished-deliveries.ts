import { and, eq, inArray, lt, or, sql, type SQL } from "drizzle-orm";
import { EVENT_PROJECTION_FIELDS } from "@musubi/sync-codec";
import { db } from "..";
import { eventOutbox, eventScopeOperations, events, outlookMoves, taskMutations, taskOutbox, tasks } from "../schema";
import type { DbTransaction } from "./calendars";
import { TASK_OUTBOX_SETTLED_CODES } from "./task-delivery-codes";

/** Events or tasks whose history one transaction looks at. */
const HISTORY_BATCH = 100;
/** Single rows one statement deletes. */
const ROW_BATCH = 1000;
const FINISHED = sql.raw("('completed', 'not-needed', 'cancelled')");

export const uuids = (ids: readonly string[]) => sql`${sql.param([...ids])}::uuid[]`;
/** The outbox end times are UTC without a zone. */
export const endedBefore = (before: Date) => sql`${before.toISOString()}::timestamp`;
/** A stored row whose data has not the shape the cleanup has to read. */
export type UnreadableRow = { table: "event_outbox" | "task_outbox" | "task_mutations" | "outlook_moves"; id: string; error: unknown };

const isUuid = (value: string) => sql.raw(`pg_input_is_valid(${value}, 'uuid')`);
/** An id from stored JSON, or null. One bad value must not fail a statement
 * about other rows; `unreadableReferences` finds and holds its row. */
const uuidOrNull = (value: string) => sql`case when ${isUuid(value)} then ${sql.raw(`(${value})::uuid`)} end`;
const elements = (value: string) => sql.raw(`jsonb_array_elements(case when jsonb_typeof(${value}) = 'array' then ${value} else '[]' end)`);
const REPLACED = "o.payload->'resolution'->'replacedOperationIDs'";
const SPLIT_REFERENCES = ["o.payload->'caldavSplit'->>'sourceOperationID'", "o.payload->'caldavSplit'->>'creationOperationID'", "o.payload->'caldavSplit'->'futureRecovery'->>'originalCreationOperationID'"];

/** The order the outbox itself uses to tell the newest change. */
const order = (row: string) => sql.raw(`(${row}.revision, ${row}.created_at, ${row}.position, ${row}.id)`);

/** Locks the histories of `ids` and returns those nobody else is working on,
 * with their rows. A writer holds the event or task row before it reads or
 * adds to the history, so once that row is locked here no change can start to
 * depend on a row about to go. Nothing waits: a busy history, or one another
 * cleanup has, is left for the next run. */
async function lockHistories(tx: DbTransaction, live: typeof events | typeof tasks, outbox: SQL, owner: SQL, ids: readonly string[]) {
  const locked = new Set((await tx.select({ id: live.id }).from(live).where(inArray(live.id, [...ids])).orderBy(live.id).for("no key update", { skipLocked: true })).map(row => row.id));
  const busy = new Set((await tx.select({ id: live.id }).from(live).where(inArray(live.id, [...ids]))).filter(row => !locked.has(row.id)).map(row => row.id));
  const free = ids.filter(id => !busy.has(id));
  return (await tx.execute<{ id: string }>(sql`select id from ${outbox} where ${owner} = any(${uuids(free)}) order by id for update skip locked`)).rows.map(row => row.id);
}

async function purgeHistories(outbox: SQL, owner: SQL, before: Date, signal: AbortSignal | undefined, purge: (tx: DbTransaction, ids: string[]) => Promise<number>) {
  const due = (await db.execute<{ id: string }>(sql`select distinct ${owner} as id from ${outbox} where status in ${FINISHED} and updated_at < ${endedBefore(before)} order by 1`)).rows.map(row => row.id);
  let deleted = 0;
  for (let at = 0; at < due.length; at += HISTORY_BATCH) {
    signal?.throwIfAborted();
    deleted += await db.transaction(async tx => {
      // Compiling the statement takes longer than one batch.
      await tx.execute(sql`set local jit = off`);
      return purge(tx, due.slice(at, at + HISTORY_BATCH));
    });
  }
  return deleted;
}

/** Finds rows that name another row in a way that cannot be read. What such a
 * row depends on is unknown, so its events are held whole. */
async function unreadableReferences() {
  const { rows } = await db.execute<{ table: "event_outbox" | "outlook_moves"; id: string; event_id: string }>(sql`
    select 'event_outbox' as table, o.id, o.event_id from event_outbox o where jsonb_typeof(o.payload) <> 'object'
      or o.payload ? 'caldavSplit' and not (${sql.join(SPLIT_REFERENCES.map(value => sql`coalesce(${isUuid(value)}, true)`), sql` and `)})
      or o.payload ? 'resolution' and (coalesce(jsonb_typeof(${sql.raw(REPLACED)}), 'array') <> 'array'
        or exists (select 1 from ${elements(REPLACED)} item where ${isUuid("item #>> '{}'")} is not true))
    union all
    select 'outlook_moves', move.id, family.id from outlook_moves move join events family on move.event_id in (family.id, family.series_id)
      where move.status = 'running' and (jsonb_typeof(move.journal->'items') is distinct from 'array'
        or exists (select 1 from ${elements("move.journal->'items'")} item where not coalesce(${isUuid("item->>'operationID'")}, true)))`);
  const unreadable = [...new Map(rows.map(row => [row.id, { table: row.table, id: row.id, error: new Error("The row names another delivery row by an id that cannot be read.") }])).values()];
  return { unreadable, eventIDs: [...new Set(rows.map(row => row.event_id))] };
}

/** Deletes the delivery rows of events that ended before `before`. Kept:
 * - every row of an event with an unfinished change, and of an event such a
 *   change or a running Outlook move refers to, through any number of steps;
 * - a cancelled row that is neither replaced nor ended by the person, until a
 *   later delete was written, and everything newer than a kept row, so an old
 *   row never becomes the event's newest again. An update retired unsent
 *   counts as replaced once later written changes cover all of its fields;
 * - the create of a copy outside the event's home while the copy is mapped:
 *   it is the proof that Musubi made that copy;
 * - the newest change of a calendar that was disconnected before it was
 *   written: the person has no action that ends it, and it alone says that the
 *   calendar's copy is not what Musubi shows. It holds no other row.
 * Unfinished is spelled as the inbox index spells it, so that index is used.
 * `offset 0` makes the walk look an event's rows up by index; without it the
 * planner reads the whole table for every batch. */
async function purgeFinishedEventDeliveries(before: Date, heldIDs: readonly string[], signal?: AbortSignal) {
  return purgeHistories(sql`event_outbox`, sql`event_id`, before, signal, async (tx, ids) => {
    const locked = await lockHistories(tx, events, sql`event_outbox`, sql`event_id`, ids);
    if (!locked.length) return 0;
    const result = await tx.execute(sql`with recursive held(event_id) as (
      (select event_id from event_outbox where status not in ('completed', 'not-needed') and status <> 'cancelled'
        union
        select unnest(${uuids(heldIDs)})
        union
        select child.event_id from outlook_moves move cross join lateral ${elements("move.journal->'items'")} item
          join event_outbox child on child.id = ${uuidOrNull("item->>'operationID'")} where move.status = 'running')
      union
      select referred.event_id from held
        cross join lateral (select * from event_outbox where event_id = held.event_id offset 0) o
        cross join lateral (
          select o.predecessor_id as id
          ${sql.join(SPLIT_REFERENCES.map(value => sql`union all select ${uuidOrNull(value)}`), sql` `)}
          union all select ${uuidOrNull("item #>> '{}'")} from ${elements(REPLACED)} item
        ) reference join event_outbox referred on referred.id = reference.id
    )
    delete from event_outbox gone where gone.id = any(${uuids(locked)})
      and gone.status in ${FINISHED} and gone.updated_at < ${endedBefore(before)}
      and not exists (select 1 from held where held.event_id = gone.event_id)
      and not exists (select 1 from event_outbox kept where kept.event_id = gone.event_id and ${order("kept")} <= ${order("gone")}
        and (kept.updated_at >= ${endedBefore(before)} or not kept.id = any(${uuids(locked)}) or (kept.status = 'cancelled' and (
          kept.error_code = 'superseded-by-resolution'
          or (kept.error_code = 'destination-disconnected' and not kept.uncertain)
          or exists (select 1 from event_outbox later where later.event_id = kept.event_id and later.external_calendar_link_id = kept.external_calendar_link_id
            and later.status = 'completed' and ${order("later")} > ${order("kept")}
            and (later.action = 'delete' or kept.error_code = 'superseded-admission-generation' and kept.action <> 'update'))
          or (kept.error_code = 'superseded-admission-generation' and kept.action = 'update' and not exists (
            select 1 from unnest(${sql.param([...EVENT_PROJECTION_FIELDS])}::text[]) fields(field)
            where (jsonb_typeof(kept.payload->'patch') is distinct from 'object' or kept.payload->'patch' ? field)
              and not exists (select 1 from event_outbox later where later.event_id = kept.event_id and later.external_calendar_link_id = kept.external_calendar_link_id
                and later.status = 'completed' and ${order("later")} > ${order("kept")}
                and (later.action <> 'update' or jsonb_typeof(later.payload->'patch') is distinct from 'object' or later.payload->'patch' ? field))))
        ) is not true)))
      and not (gone.action = 'create' and gone.status = 'completed' and exists (
        select 1 from external_events mapping join events event on event.id = mapping.event_id
        where mapping.event_id = gone.event_id and mapping.calendar_id = gone.calendar_id and mapping.provider = gone.provider
          and event.origin_calendar_id is distinct from gone.calendar_id))
      and not (gone.status = 'cancelled' and gone.error_code = 'destination-disconnected' and not exists (
        select 1 from event_outbox newer where newer.event_id = gone.event_id and newer.external_calendar_link_id = gone.external_calendar_link_id
          and ${order("newer")} > ${order("gone")}))`);
    return result.rowCount ?? 0;
  });
}

/** Deletes the delivery rows of tasks that ended before `before`. Kept:
 * - every row of a task with an unfinished change;
 * - every row of a task that still shows, at its home, a change that ended
 *   without being written: the next change is compared with what it was made
 *   against, and the next read takes the calendar's version whole;
 * - every row of a task whose delete was cancelled while its calendar is
 *   still connected, and a row before a delete that ended later: their
 *   addresses keep the deleted copy from being imported again;
 * - a cancelled row with no known end, and everything newer than a kept row;
 * - below a row that stays, the rows of the same calendar down to the last
 *   written one: the next change takes its address and base from there
 *   (`resolveTaskOutboxPredecessorEvidence`) and needs nothing older. */
async function purgeFinishedTaskDeliveries(before: Date, signal?: AbortSignal) {
  return purgeHistories(sql`task_outbox`, sql`task_id`, before, signal, async (tx, ids) => {
    const locked = await lockHistories(tx, tasks, sql`task_outbox`, sql`task_id`, ids);
    if (!locked.length) return 0;
    const result = await tx.execute(sql`with ended as materialized (select gone.* from task_outbox gone where gone.id = any(${uuids(locked)})
      and gone.status in ${FINISHED} and gone.updated_at < ${endedBefore(before)}
      and not exists (select 1 from task_outbox open where open.task_id = gone.task_id and open.status not in ${FINISHED})
      and not exists (select 1 from task_outbox shown join tasks task on task.id = shown.task_id
        join external_tasks mapping on mapping.task_id = shown.task_id and mapping.calendar_id = shown.calendar_id
        where shown.task_id = gone.task_id and shown.status in ('not-needed', 'cancelled') and task.deleted_at is null
          and shown.calendar_id = coalesce(task.origin_calendar_id, task.calendar_id) and mapping.accepted_revision < shown.revision)
      and not exists (select 1 from task_outbox removal join external_calendars link on link.id = removal.external_calendar_link_id
        where removal.task_id = gone.task_id and removal.action = 'delete' and removal.status = 'cancelled'
          and not exists (select 1 from task_outbox later where later.task_id = removal.task_id and later.external_calendar_link_id = removal.external_calendar_link_id
            and ${order("later")} > ${order("removal")}
            and ((later.action = 'delete' and later.status in ('completed', 'not-needed')) or (later.action = 'create' and later.status = 'completed'))))
      and not exists (select 1 from task_outbox removal where removal.task_id = gone.task_id and removal.external_calendar_link_id = gone.external_calendar_link_id
        and removal.action = 'delete' and removal.updated_at >= ${endedBefore(before)} and ${order("removal")} > ${order("gone")})
      and not exists (select 1 from task_outbox kept where kept.task_id = gone.task_id and ${order("kept")} <= ${order("gone")}
        and (kept.updated_at >= ${endedBefore(before)} or not kept.id = any(${uuids(locked)}) or (kept.status = 'cancelled' and (
          kept.error_code = any(${sql.param([...TASK_OUTBOX_SETTLED_CODES])}::text[])) is not true))))
    delete from task_outbox gone using ended where gone.id = ended.id and not exists (
      select 1 from task_outbox stays where stays.task_id = ended.task_id and stays.external_calendar_link_id = ended.external_calendar_link_id
        and ${order("stays")} > ${order("ended")} and not exists (select 1 from ended other where other.id = stays.id)
        and not exists (select 1 from task_outbox written where written.task_id = ended.task_id and written.external_calendar_link_id = ended.external_calendar_link_id
          and ${order("written")} > ${order("ended")} and ${order("written")} <= ${order("stays")} and written.status = 'completed'
          and (jsonb_typeof(written.result_ref) = 'object' or (written.payload->'shownBase' = 'true'::jsonb and written.external_task_id is not null))))`);
    return result.rowCount ?? 0;
  });
}

/** Runs one bounded delete until it finds less than a full batch. */
async function purgeRows(signal: AbortSignal | undefined, purge: () => Promise<{ rowCount: number | null }>) {
  let deleted = 0;
  for (;;) {
    signal?.throwIfAborted();
    const count = (await purge()).rowCount ?? 0;
    deleted += count;
    if (count < ROW_BATCH) return deleted;
  }
}

const isReadableFork = sql.raw("pg_input_is_valid(m.fork_request->>'sourceTaskID', 'uuid') and pg_input_is_valid(m.fork_request->>'expectedRevision', 'integer')");

async function unreadableForks(before: Date): Promise<UnreadableRow[]> {
  const { rows } = await db.execute<{ id: string }>(sql`select m.mutation_id as id from task_mutations m where m.created_at < ${endedBefore(before)}
    and m.operation = 'fork' and m.fork_request is not null and (${isReadableFork}) is not true`);
  return rows.map(({ id }) => ({ table: "task_mutations", id, error: new Error("The copy request does not name its source.") }));
}

/** Deletes the request keys of task changes saved before `before`. The key of
 * a copy stays while its source is still at the revision the request names:
 * a client keeps that key without an age limit, and only the key stops the
 * same request from making a second copy. Every other repeat is refused by
 * the task's revision or its own ID. */
async function purgeTaskMutations(before: Date, signal?: AbortSignal) {
  return purgeRows(signal, () => db.delete(taskMutations).where(sql`(${taskMutations.actorID}, ${taskMutations.mutationID}) in (
    select m.actor_id, m.mutation_id from task_mutations m where m.created_at < ${endedBefore(before)}
      and not (m.operation = 'fork' and (m.fork_request is null or (${isReadableFork}) is not true or exists (select 1 from tasks source
        where source.id::text = lower(m.fork_request->>'sourceTaskID') and source.deleted_at is null and source.revision::text = m.fork_request->>'expectedRevision')))
    order by m.created_at limit ${ROW_BATCH} for update skip locked)`));
}

/** Deletes the request keys of series changes saved before `before`. A repeat
 * after that is refused by the revision its own change moved. */
async function purgeEventScopeOperations(before: Date, signal?: AbortSignal) {
  return purgeRows(signal, () => db.delete(eventScopeOperations).where(sql`(${eventScopeOperations.actorID}, ${eventScopeOperations.operationID}) in (
    select o.actor_id, o.operation_id from event_scope_operations o where o.created_at < ${before.toISOString()}::timestamptz
    order by o.created_at limit ${ROW_BATCH} for update skip locked)`));
}

/** Deletes Outlook series moves that ended, and previews that expired, before
 * `before`. A stopped move stays while one of its writes is unfinished: that
 * write still records its result in the move. */
async function purgeOutlookMoves(before: Date, signal?: AbortSignal) {
  const ended = db.select({ id: outlookMoves.id }).from(outlookMoves).where(and(
    or(and(inArray(outlookMoves.status, ["completed", "stopped"]), lt(outlookMoves.updatedAt, before)),
      and(eq(outlookMoves.status, "preview"), lt(outlookMoves.expiresAt, before))),
    sql`not exists (select 1 from ${eventOutbox} where ${eventOutbox.status} not in ('completed', 'not-needed') and ${eventOutbox.status} <> 'cancelled'
      and ${eventOutbox.payload}->'graphOccurrenceContent'->'bulkMove'->>'operationID' = ${outlookMoves.id}::text)`,
  )).limit(ROW_BATCH).for("update", { skipLocked: true });
  return purgeRows(signal, () => db.delete(outlookMoves).where(inArray(outlookMoves.id, ended)));
}

/** Deletes tasks deleted before `before`, once no delivery row of theirs is
 * left and no calendar copy is still known to exist. */
async function purgeDeletedTasks(before: Date, signal?: AbortSignal) {
  const ended = db.select({ id: tasks.id }).from(tasks).where(and(lt(tasks.deletedAt, before),
    sql`not exists (select 1 from ${taskOutbox} where ${taskOutbox.taskID} = ${tasks.id})`,
    sql`not exists (select 1 from external_tasks copy where copy.task_id = ${tasks.id} and (copy.etag is not null or copy.projection_baseline is not null))`,
  )).limit(ROW_BATCH).for("update", { skipLocked: true });
  return purgeRows(signal, () => db.delete(tasks).where(inArray(tasks.id, ended)));
}

/** Deletes what ended for good before `before`: Outlook moves first, because
 * a move refers to delivery rows, and deleted tasks last, because their
 * delivery rows have to be gone. Returns the number of deleted rows, and the
 * rows it kept because it could not read them. An aborted `signal` ends it
 * between two batches by throwing its reason; the next run goes on from there. */
export async function purgeFinishedRecords(before: Date, signal?: AbortSignal) {
  const outlookMoves = await purgeOutlookMoves(before, signal);
  const references = await unreadableReferences();
  return {
    outlookMoves,
    eventDeliveries: await purgeFinishedEventDeliveries(before, references.eventIDs, signal),
    eventScopeOperations: await purgeEventScopeOperations(before, signal),
    taskDeliveries: await purgeFinishedTaskDeliveries(before, signal),
    taskMutations: await purgeTaskMutations(before, signal),
    tasks: await purgeDeletedTasks(before, signal),
    unreadable: [...references.unreadable, ...await unreadableForks(before)],
  };
}
