import { isDeepStrictEqual } from "node:util";
import { inArray, sql, type SQL } from "drizzle-orm";
import { encodeEventV1, encodeTaskV1, parseNativeWritePlanV1, type EncodedSyncWriteV1, type SyncCodecProvider } from "@musubi/sync-codec";
import { EventSchema, TaskSchema, type SyncOperationEnvelope } from "@musubi/types";
import { db } from "..";
import { eventOutbox, events, taskOutbox, tasks } from "../schema";
import type { DbTransaction } from "./calendars";
import { taskProjectionWithoutContent, withoutContent } from "./content-redaction";
import type { EventOutboxRow } from "./event-outbox";
import { endedBefore, uuids, type UnreadableRow } from "./finished-deliveries";
import { decodeEventOutboxOperation, decodeTaskOutboxOperation } from "./outbox-operation";
import type { TaskOutboxRow } from "./task-outbox";

/** Series, with all their occurrences, that one transaction strips. */
const FAMILY_BATCH = 50;
const UNFINISHED = sql.raw("status not in ('completed', 'not-needed') and status <> 'cancelled'");

const json = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** The same operation for the same address, encoded from a record without
 * text. The identity and the plan keep every rule the decoder checks. */
function strippedEnvelope(row: EventOutboxRow | TaskOutboxRow, pinned: SyncOperationEnvelope, encode: (context: { action: EventOutboxRow["action"]; operationId: string; uid?: string; acceptedAt: string }) => EncodedSyncWriteV1) {
  const plan = parseNativeWritePlanV1(pinned.serializer, pinned.operation.action, pinned.operation.kind, pinned.nativePlan.data);
  const encoded = encode({ action: row.action, operationId: row.id.toLowerCase(), acceptedAt: row.createdAt.toISOString(),
    ...(plan?.planKind === "caldav-properties" ? { uid: plan.uid } : {}) });
  if (!isDeepStrictEqual(encoded.serializer, pinned.serializer)) throw new Error("The delivery row was written by another serializer.");
  return { ...pinned, admittedProjection: encoded.admittedProjection, nativePlan: encoded.nativePlan };
}

/** Throws when the row cannot be read: then nothing may be taken out of it. */
export function strippedEventRow(row: EventOutboxRow) {
  const decoded = decodeEventOutboxOperation(row);
  if (decoded.kind === "blocked") throw new Error("The delivery row holds an operation this server cannot read.");
  const { patch: _patch, providerProjection: _projection, operationEnvelope: _envelope, ...kept } = row.payload;
  const event = EventSchema.parse(withoutContent(row.payload.event));
  const payload: EventOutboxRow["payload"] = json({ ...withoutContent(kept), event, contentRemoved: true as const,
    ...(decoded.kind === "pinned-v1" ? { operationEnvelope: strippedEnvelope(row, decoded.envelope, context =>
      encodeEventV1(row.provider as SyncCodecProvider, event, {}, context)) } : {}) });
  if (decodeEventOutboxOperation({ ...row, payload }).kind !== decoded.kind) throw new Error("The delivery row cannot be read without its text.");
  return { payload, remoteSnapshot: json(withoutContent(row.remoteSnapshot)) };
}

export function strippedTaskRow(row: TaskOutboxRow) {
  const decoded = decodeTaskOutboxOperation(row);
  if (decoded.kind === "blocked") throw new Error("The delivery row holds an operation this server cannot read.");
  const { providerProjection: _projection, dispatchProjection, dispatchResolution: _resolution, dispatchProjectionWitness: _witness,
    unseenDates: _unseen, replaceUnseenDates: _replaced, operationEnvelope: _envelope, ...kept } = row.payload;
  const task = TaskSchema.parse(withoutContent(row.payload.task));
  const operationEnvelope = decoded.kind === "pinned-v1" ? strippedEnvelope(row, decoded.envelope, context =>
    encodeTaskV1(row.provider as SyncCodecProvider, task, undefined, context)) : undefined;
  const payload: TaskOutboxRow["payload"] = json({ ...withoutContent(kept), task, contentRemoved: true as const,
    ...(operationEnvelope ? { operationEnvelope } : {}),
    // That a write may have been sent stays known; a delete repeats the
    // projection its own plan names.
    ...(dispatchProjection ? { dispatchProjection: taskProjectionWithoutContent(dispatchProjection, operationEnvelope?.admittedProjection.data as Record<string, unknown> | undefined) } : {}) });
  if (decodeTaskOutboxOperation({ ...row, payload }).kind !== decoded.kind) throw new Error("The delivery row cannot be read without its text.");
  return { payload, remoteSnapshot: json(withoutContent(row.remoteSnapshot)) };
}

const jsonb = (value: unknown) => value == null ? sql`null` : sql`${JSON.stringify(value)}::jsonb`;

/** Strips the rows it can read and reports the others. Nothing but the text
 * changes: neither the status nor the time a row ended. */
async function stripRows<Row extends EventOutboxRow | TaskOutboxRow>(tx: DbTransaction, table: "event_outbox" | "task_outbox", rows: Row[],
  strip: (row: Row) => { payload: Row["payload"]; remoteSnapshot: unknown }, unreadable: UnreadableRow[]) {
  let stripped = 0;
  for (const row of rows) {
    let next;
    try { next = strip(row); } catch (error) { unreadable.push({ table, id: row.id, error }); continue; }
    if (isDeepStrictEqual(next.payload, row.payload) && isDeepStrictEqual(next.remoteSnapshot, row.remoteSnapshot)) continue;
    await tx.execute(sql`update ${sql.raw(table)} set payload = ${jsonb(next.payload)}, remote_snapshot = ${jsonb(next.remoteSnapshot)} where id = ${row.id}`);
    stripped++;
  }
  return stripped;
}

const isAttempted = (row: EventOutboxRow | TaskOutboxRow) => row.status === "attempting" || row.leaseToken !== null;

/** Events deleted before `before`, and events that are gone while rows of
 * theirs remain, each with its series. Left out until it is settled:
 * - an event one half of an open CalDAV split belongs to while the other half
 *   is an event that stays: the halves are written from one plan;
 * - an occurrence of a series that stays while a change of the whole series is
 *   open: that change is compared with every occurrence it was planned with. */
async function dueEvents(before: Date) {
  const { rows } = await db.execute<{ id: string; family: string }>(sql`
    select id, coalesce(series_id, id) as family from events where deleted_at < ${endedBefore(before)}
    union all
    select o.event_id, o.event_id from event_outbox o where not exists (select 1 from events where events.id = o.event_id)
      group by o.event_id having bool_and(o.created_at < ${endedBefore(before)} or o.payload ? 'contentRemoved')`);
  const due = new Map(rows.map(row => [row.id, row.family]));
  const links = (await db.execute<{ id: string; other: string; split: boolean }>(sql`
    with open as materialized (select id, event_id, payload from event_outbox where ${UNFINISHED})
    select o.event_id as id, half.event_id as other, true as split from open o
      cross join lateral (values (o.payload->'caldavSplit'->>'sourceOperationID'), (o.payload->'caldavSplit'->>'creationOperationID')) reference(id)
      join event_outbox half on half.id = case when pg_input_is_valid(reference.id, 'uuid') then reference.id::uuid end
      where o.payload ? 'caldavSplit'
    union all
    select e.id, e.series_id, false from open o join events e on e.series_id = o.event_id
      where o.payload ?| array['caldavSeries', 'caldavSplit', 'caldavSeriesDeletion', 'graphSeriesDeletion'] and not o.payload ? 'contentRemoved'`)).rows;
  for (let held = true; held;) {
    held = false;
    for (const { id, other, split } of links) {
      if (due.has(id) && !due.has(other)) held = due.delete(id) || held;
      if (split && due.has(other) && !due.has(id)) held = due.delete(other) || held;
    }
  }
  const families = new Map<string, string[]>();
  for (const [id, family] of due) families.set(family, [...families.get(family) ?? [], id]);
  return [...families.values()];
}

/** Locks whole families and returns the ids of those nobody works on. */
async function lockIdle<Row extends EventOutboxRow | TaskOutboxRow>(tx: DbTransaction, live: typeof events | typeof tasks, families: string[][],
  read: (ids: string[]) => Promise<Row[]>, count: (ids: string[]) => SQL, owner: (row: Row) => string) {
  const ids = families.flat();
  const locked = new Set((await tx.select({ id: live.id }).from(live).where(inArray(live.id, ids)).orderBy(live.id).for("no key update", { skipLocked: true })).map(row => row.id));
  const present = (await tx.select({ id: live.id }).from(live).where(inArray(live.id, ids))).map(row => row.id);
  const rows = await read(ids);
  const known = new Set(rows.map(row => row.id));
  const all = (await tx.execute<{ id: string; owner: string }>(count(ids))).rows;
  const busy = new Set([...present.filter(id => !locked.has(id)), ...rows.filter(isAttempted).map(owner), ...all.filter(row => !known.has(row.id)).map(row => row.owner)]);
  const idle = families.filter(family => !family.some(id => busy.has(id))).flat();
  return { idle, rows: rows.filter(row => idle.includes(owner(row))) };
}

/** Rows of events and tasks that stay, whose own text nobody needs:
 * - an Outlook series delete that was never written: it holds the whole
 *   series, also when it removes one occurrence of it;
 * - a change whose calendar was disconnected: it is never sent, and stays only
 *   to say so. */
async function stripUnsendable(before: Date, unreadable: UnreadableRow[]) {
  const disconnected = (outbox: typeof eventOutbox | typeof taskOutbox) => sql`${outbox.errorCode} = 'destination-disconnected' and ${outbox.updatedAt} < ${endedBefore(before)}`;
  const eventRows = await db.transaction(async tx => {
    const rows = await tx.select().from(eventOutbox).where(sql`not ${eventOutbox.payload} ? 'contentRemoved'
      and (${eventOutbox.payload} ? 'graphSeriesDeletion' and ${eventOutbox.createdAt} < ${endedBefore(before)}
        or ${disconnected(eventOutbox)})
      and exists (select 1 from events where events.id = ${eventOutbox.eventID} and events.deleted_at is null)`)
      .orderBy(eventOutbox.id).for("update", { skipLocked: true });
    return stripRows(tx, "event_outbox", rows.filter(row => !isAttempted(row)), strippedEventRow, unreadable);
  });
  const taskRows = await db.transaction(async tx => {
    const rows = await tx.select().from(taskOutbox).where(sql`not ${taskOutbox.payload} ? 'contentRemoved'
      and ${disconnected(taskOutbox)}
      and exists (select 1 from tasks where tasks.id = ${taskOutbox.taskID} and tasks.deleted_at is null)`)
      .orderBy(taskOutbox.id).for("update", { skipLocked: true });
    return stripRows(tx, "task_outbox", rows.filter(row => !isAttempted(row)), strippedTaskRow, unreadable);
  });
  return { events: eventRows, tasks: taskRows };
}

async function stripEvents(before: Date, unreadable: UnreadableRow[]) {
  let stripped = 0;
  const families = await dueEvents(before);
  for (let at = 0; at < families.length; at += FAMILY_BATCH) stripped += await db.transaction(async tx => {
    const { idle, rows } = await lockIdle(tx, events, families.slice(at, at + FAMILY_BATCH),
      ids => tx.select().from(eventOutbox).where(inArray(eventOutbox.eventID, ids)).orderBy(eventOutbox.id).for("update", { skipLocked: true }),
      ids => sql`select id, event_id as owner from event_outbox where event_id = any(${uuids(ids)})`, row => row.eventID);
    const count = await stripRows(tx, "event_outbox", rows, strippedEventRow, unreadable);
    await tx.execute(sql`update events set name = '', description = null, location = null, url = null, organizer = ''
      where id = any(${uuids(idle)}) and (name, organizer) is distinct from ('', '') or id = any(${uuids(idle)}) and num_nonnulls(description, location, url) > 0`);
    // Storage of a removed feature; nothing reads it.
    await tx.execute(sql`update event_shares set content = '{}', theme = '{}' where event_id = any(${uuids(idle)}) and (content, theme) is distinct from ('{}'::jsonb, '{}'::jsonb)`);
    await blankJson(tx, "external_events", "provider_state", sql`event_id = any(${uuids(idle)})`);
    await blankJson(tx, "outlook_moves", "journal", sql`event_id = any(${uuids(idle)}) and (lease_until is null or lease_until < clock_timestamp())`);
    return count;
  });
  return stripped;
}

/** Table and column are names from this file, never input. */
async function blankJson(tx: DbTransaction, table: string, column: string, where: SQL) {
  const { rows } = await tx.execute<{ id: string; value: unknown }>(sql`select id, ${sql.raw(column)} as value from ${sql.raw(table)}
    where ${where} and ${sql.raw(column)} is not null order by id for update`);
  for (const { id, value } of rows) {
    const next = json(withoutContent(value));
    if (!isDeepStrictEqual(next, value)) await tx.execute(sql`update ${sql.raw(table)} set ${sql.raw(column)} = ${jsonb(next)} where id = ${id}`);
  }
}

async function stripTasks(before: Date, unreadable: UnreadableRow[]) {
  const due = (await db.execute<{ id: string }>(sql`
    select id from tasks where deleted_at < ${endedBefore(before)}
    union all
    select o.task_id from task_outbox o where not exists (select 1 from tasks where tasks.id = o.task_id)
      group by o.task_id having bool_and(o.created_at < ${endedBefore(before)} or o.payload ? 'contentRemoved')`)).rows.map(row => [row.id]);
  let stripped = 0;
  for (let at = 0; at < due.length; at += FAMILY_BATCH) stripped += await db.transaction(async tx => {
    const { idle, rows } = await lockIdle(tx, tasks, due.slice(at, at + FAMILY_BATCH),
      ids => tx.select().from(taskOutbox).where(inArray(taskOutbox.taskID, ids)).orderBy(taskOutbox.id).for("update", { skipLocked: true }),
      ids => sql`select id, task_id as owner from task_outbox where task_id = any(${uuids(ids)})`, row => row.taskID);
    const count = await stripRows(tx, "task_outbox", rows, strippedTaskRow, unreadable);
    await tx.execute(sql`update tasks set title = '', description = null, url = null where id = any(${uuids(idle)}) and (title <> '' or num_nonnulls(description, url) > 0)`);
    await blankJson(tx, "external_tasks", "projection_baseline", sql`task_id = any(${uuids(idle)})`);
    return count;
  });
  return stripped;
}

/** Takes title, notes, place and people out of everything that is left of
 * events and tasks deleted before `before`, and out of changes that are never
 * sent (`stripUnsendable`). What stays is what their delete
 * needs: ids, addresses, versions, times and states. Runs after the purges, so
 * it meets only rows those keep. A row that cannot be read is left as it is
 * and returned. Repeating it changes nothing. */
export async function removeDeletedContent(before: Date) {
  const unreadable: UnreadableRow[] = [];
  const unsendable = await stripUnsendable(before, unreadable);
  return { events: unsendable.events + await stripEvents(before, unreadable), tasks: unsendable.tasks + await stripTasks(before, unreadable), unreadable };
}
