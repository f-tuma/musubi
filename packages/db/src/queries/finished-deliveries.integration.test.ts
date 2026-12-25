import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, inArray, sql } from "drizzle-orm";
import { Pool } from "pg";
import { resolveEventTimeEdit } from "@musubi/calendar";
import type { Event, Task } from "@musubi/types";
// Test support shared with the reference conformance; pg is the only port it uses.
import { dropIdleDatabase } from "../../../../apps/sync-reference/conformance/sessions.mjs";
import type { EventOutboxRow } from "./event-outbox";
import type { TaskOutboxRow } from "./task-outbox";

// The cleanup reads every row of its tables, so it gets a database of its own.
async function main() {
  assert.equal(process.env.ENVIRONMENT, "test", "Use a disposable test database");
  const adminUrl = process.env.DATABASE_URL; assert(adminUrl, "Explicit disposable PostgreSQL URL required");
  const databaseName = `finished_deliveries_${randomUUID().replaceAll("-", "")}`, databaseUrl = new URL(adminUrl); databaseUrl.pathname = `/${databaseName}`;
  const admin = new Pool({ connectionString: adminUrl, max: 1 });
  let created = false, closeDb: (() => Promise<void>) | undefined;
  try {
    await admin.query(`CREATE DATABASE "${databaseName}"`); created = true;
    process.env.DATABASE_URL = databaseUrl.href;
    const { db, user, calendarEvents, events, tasks, externalCalendars, externalEvents, externalTasks, eventOutbox, taskOutbox,
      taskMutations, eventScopeOperations, outlookMoves, createCalendar, createTask, updateTask, forkTask, removeTask, getTaskForkReplay,
      getTaskMutationReceipt, getTaskOutboxPredecessorEvidence, TaskOutboxPredecessorError, getEventDeliveryInbox, applyLocalEventScope, purgeFinishedRecords, DuplicateTaskMutationError } = await import("..");
    closeDb = () => db.$client.end();
    const { migrateDatabase } = await import("../migrate");
    await migrateDatabase();

    const limit = new Date("2026-06-01T12:00:00.000Z"), old = new Date(limit.getTime() - 1), young = limit;
    const owner = `finished-${randomUUID()}`;
    await db.insert(user).values({ id: owner, name: owner, email: `${owner}@example.test` });
    const home = await createCalendar({ creatorID: owner, name: "Home", color: "#112233" });
    const other = await createCalendar({ creatorID: owner, name: "Other", color: "#112233" });
    const [link] = await db.insert(externalCalendars).values({ calendarID: home.id, provider: "google", userID: owner, accountID: "fixture",
      externalCalendarID: "fixture-home", supportsTasks: true }).returning();
    const time = resolveEventTimeEdit({ kind: "zoned", timeZone: "Europe/Prague", startLocal: "2026-03-28T09:00:00", endLocal: "2026-03-28T10:00:00" });

    const event = async (values: Partial<typeof events.$inferInsert> = {}) => {
      const [row] = await db.insert(events).values({ id: randomUUID(), creatorID: owner, originCalendarID: home.id, organizer: "", title: "Event", color: "#112233", ...time, ...values }).returning();
      return row!;
    };
    const eventRow = async (eventID: string, values: Partial<EventOutboxRow> = {}) => {
      const id = values.id ?? randomUUID(), revision = values.revision ?? 1;
      await db.insert(eventOutbox).values({ id, actorID: owner, mutationID: randomUUID(), position: 0, eventID, revision, calendarID: home.id,
        externalCalendarLinkID: link!.id, provider: "google", userID: owner, accountID: "fixture", externalCalendarID: "fixture-home", action: "update",
        payload: { event: { id: eventID, title: "Private text" } as Event }, status: "completed", createdAt: old, updatedAt: old, ...values });
      return id;
    };
    const task = async (values: Partial<typeof tasks.$inferInsert> = {}) => {
      const [row] = await db.insert(tasks).values({ id: randomUUID(), creatorID: owner, calendarID: home.id, originCalendarID: home.id, title: "Task", ...values }).returning();
      return row!;
    };
    const taskRow = async (taskID: string, values: Partial<TaskOutboxRow> = {}) => {
      const id = values.id ?? randomUUID(), revision = values.revision ?? 1;
      await db.insert(taskOutbox).values({ id, actorID: owner, mutationID: randomUUID(), position: 0, taskID, revision, calendarID: home.id,
        externalCalendarLinkID: link!.id, provider: "google", userID: owner, accountID: "fixture", externalCalendarID: "fixture-home", providerAccessRevision: 0,
        action: "update", payload: { task: { id: taskID, title: "Private text" } as Task }, status: "completed", createdAt: old, updatedAt: old, ...values });
      return id;
    };
    const left = async (ids: string[]) => [
      ...await db.select({ id: eventOutbox.id }).from(eventOutbox).where(inArray(eventOutbox.id, ids)),
      ...await db.select({ id: taskOutbox.id }).from(taskOutbox).where(inArray(taskOutbox.id, ids)),
    ].map(row => row.id).sort();
    const expectLeft = async (name: string, all: string[], kept: string[]) => {
      await purgeFinishedRecords(limit);
      assert.deepEqual(await left(all), [...kept].sort(), name);
    };

    // Each status, and the age limit from both sides.
    const statuses = ["pending", "attempting", "completed", "not-needed", "conflict", "not-written", "unconfirmed", "retry", "blocked", "cancelled"] as const;
    const all: string[] = [], kept: string[] = [];
    for (const status of statuses) for (const updatedAt of [old, young]) for (const kind of ["event", "task"] as const) {
      const errorCode = status !== "cancelled" ? null : kind === "event" ? "superseded-by-resolution" : "conflict-discarded";
      const id = kind === "event" ? await eventRow((await event()).id, { status, updatedAt, errorCode })
        : await taskRow((await task()).id, { status, updatedAt, errorCode: errorCode as TaskOutboxRow["errorCode"] });
      all.push(id);
      if (updatedAt === young || !["completed", "not-needed", "cancelled"].includes(status)) kept.push(id);
    }
    await expectLeft("only finished rows from before the limit go", all, kept);
    await db.delete(eventOutbox); await db.delete(taskOutbox);

    // A finished row stays while an unfinished row of the same history is left.
    for (const status of statuses.filter(status => !["completed", "not-needed", "cancelled"].includes(status))) {
      const e = await event(), t = await task();
      const done = await eventRow(e.id), open = await eventRow(e.id, { revision: 2, status, predecessorID: done });
      const taskDone = await taskRow(t.id), taskOpen = await taskRow(t.id, { revision: 2, status, predecessorID: taskDone });
      const ids = [done, open, taskDone, taskOpen];
      await expectLeft(`${status} keeps its history`, ids, ids);
      await db.update(eventOutbox).set({ status: "completed", updatedAt: old }).where(eq(eventOutbox.id, open));
      await db.update(taskOutbox).set({ status: "completed", updatedAt: old }).where(eq(taskOutbox.id, taskOpen));
      await expectLeft("a settled history goes", ids, []);
    }

    // References to rows of other events, through more than one step.
    {
      const [a, b, c, d] = await Promise.all([event(), event(), event(), event()]);
      const source = await eventRow(a.id), replaced = await eventRow(d.id);
      const creation = await eventRow(b.id, { payload: { event: { id: b.id } as Event, resolution: { replacedOperationIDs: [replaced] } } as unknown as EventOutboxRow["payload"] });
      const open = await eventRow(c.id, { status: "blocked", payload: { event: { id: c.id } as Event, caldavSplit: { sourceOperationID: source, creationOperationID: creation } } as unknown as EventOutboxRow["payload"] });
      const ids = [source, replaced, creation, open];
      await expectLeft("an unfinished split keeps the rows it refers to", ids, ids);
      await db.update(eventOutbox).set({ status: "not-needed", updatedAt: old }).where(eq(eventOutbox.id, open));
      await expectLeft("a settled split keeps nothing", ids, []);
    }

    // An old row never becomes the newest of its history again.
    {
      const e = await event();
      const first = await eventRow(e.id), refused = await eventRow(e.id, { revision: 2, status: "cancelled", errorCode: "organizer-not-dispatched" });
      const third = await eventRow(e.id, { revision: 3 });
      await expectLeft("a cancelled change without a known end and what follows it stay", [first, refused, third], [refused, third]);
      const removal = await eventRow(e.id, { revision: 4, action: "delete" });
      await expectLeft("a written delete ends it", [refused, third, removal], []);
      for (const uncertain of [true, false]) {
        const cut = await eventRow((await event()).id, { status: "cancelled", errorCode: "destination-disconnected", uncertain });
        const taskCut = await taskRow((await task()).id, { status: "cancelled", errorCode: "destination-disconnected", uncertain });
        await expectLeft(`disconnected, uncertain ${uncertain}`, [cut, taskCut], [cut, taskCut]);
      }
      // The notice of a disconnected calendar has no action that ends it. Only
      // the newest change of that calendar is one, and it holds nothing else.
      const cut = { status: "cancelled", errorCode: "destination-disconnected" } as const, otherLink = randomUUID(), e2 = await event();
      const notices = [await eventRow(e2.id, cut), await eventRow(e2.id, { ...cut, revision: 2 }), await eventRow(e2.id, { revision: 3, externalCalendarLinkID: otherLink })];
      await expectLeft("only the notice stays", notices, [notices[1]!]);
      const shown = (await getEventDeliveryInbox(owner)).items.map(item => item.eventId);
      assert.ok(shown.includes(e2.id), "and it is still shown");
      // What an unconfirmed change left at the provider is unknown, so it holds every newer row of the event.
      const e3 = await event(), unknown = [await eventRow(e3.id, { ...cut, uncertain: true }), await eventRow(e3.id, { revision: 2, externalCalendarLinkID: otherLink })];
      await expectLeft("an unconfirmed one also keeps newer rows of another calendar", unknown, unknown);
      // A task's notice ends when the person drops the change.
      const t = await task(), waits = await taskRow(t.id, { status: "blocked", errorCode: "destination-disconnected" });
      await expectLeft("a stopped task change stays", [waits], [waits]);
      await db.update(taskOutbox).set({ status: "not-needed", errorCode: "unconfirmed-discarded" }).where(eq(taskOutbox.id, waits));
      await expectLeft("a dropped one goes", [waits], []);
      const middle = await event();
      const rows = [await eventRow(middle.id), await eventRow(middle.id, { revision: 2, updatedAt: young }), await eventRow(middle.id, { revision: 3 })];
      await expectLeft("rows after a younger one stay", rows, rows.slice(1));
    }

    // An update retired unsent holds fields the provider may never have got.
    {
      const patched = (patch?: object) => ({ payload: { event: {}, ...(patch ? { patch } : {}) } as unknown as EventOutboxRow["payload"] });
      const unsent = { status: "cancelled", errorCode: "superseded-admission-generation" } as const, fields = { title: "New", location: null };
      const history = async (first: Partial<EventOutboxRow>, ...later: Partial<EventOutboxRow>[]) => {
        const e = await event(), ids: string[] = [];
        for (const [at, values] of [first, ...later].entries()) ids.push(await eventRow(e.id, { revision: at + 1, ...values }));
        return ids;
      };
      const stays = async (name: string, ids: string[]) => expectLeft(name, ids, ids), goes = async (name: string, ids: string[]) => expectLeft(name, ids, []);
      const retired = { ...unsent, ...patched(fields) };
      await stays("alone", await history(retired));
      await stays("one of two fields written later", await history(retired, patched({ title: "Newer" })));
      await stays("the other field only in a change that was not written", await history(retired, patched({ title: "Newer" }), { ...patched({ location: "x" }), status: "not-needed" }));
      await stays("the other field only in another calendar", await history(retired, patched({ title: "Newer" }), { ...patched({ location: "x" }), externalCalendarLinkID: randomUUID() }));
      const before = await history(patched({ location: "x" }), retired); await expectLeft("the other field written before", before, before.slice(1));
      await goes("each field written by some later change", await history(retired, patched({ title: "Newer" }), patched({ location: "x" })));
      await goes("a whole later write", await history(retired, patched()));
      await goes("a later delete", await history(retired, { action: "delete" }));
      await stays("a whole update needs every field", await history({ ...unsent, ...patched() }, patched({ title: "a", description: "b", location: "c", start: "d", end: "e", isAllDay: false })));
      await goes("and goes with every field", await history({ ...unsent, ...patched() }, patched({ title: "a", description: "b", location: "c", start: "d", end: "e", isAllDay: false, recurrence: null })));
      await goes("a create goes with any later write", await history({ ...unsent, ...patched(), action: "create" }, patched({ title: "a" })));
    }

    // The create of a copy is the proof that Musubi made it, while the copy is mapped.
    {
      const e = await event({ originCalendarID: other.id }), create = await eventRow(e.id, { action: "create" });
      await db.insert(externalEvents).values({ provider: "google", eventID: e.id, calendarID: home.id, externalCalendarID: "fixture-home", externalEventID: "copy" });
      await expectLeft("the create of a mapped copy stays", [create], [create]);
      await db.delete(externalEvents).where(eq(externalEvents.eventID, e.id));
      await expectLeft("without the copy it goes", [create], []);
    }

    // Tasks: the delivery base of the next change, and the addresses of deletes.
    {
      const t = await task({ revision: 2 });
      const mapping = { provider: "google", taskID: t.id, calendarID: home.id, externalCalendarID: "fixture-home", externalTaskID: "shown", externalCalendarLinkID: link!.id };
      await db.insert(externalTasks).values({ ...mapping, acceptedRevision: 1 });
      const ids = [await taskRow(t.id), await taskRow(t.id, { revision: 2, status: "cancelled", errorCode: "conflict-discarded" })];
      await expectLeft("a discarded change still shown at home keeps the base", ids, ids);
      await db.update(externalTasks).set({ acceptedRevision: 2 }).where(eq(externalTasks.taskID, t.id));
      await expectLeft("a later accepted version ends it", ids, []);

      const removed = await task({ revision: 2, deletedAt: old });
      await db.insert(externalTasks).values({ ...mapping, taskID: removed.id, externalTaskID: "removed", acceptedRevision: 1 });
      const unshown = [await taskRow(removed.id), await taskRow(removed.id, { revision: 2, status: "cancelled", errorCode: "conflict-discarded" })];
      await expectLeft("a deleted task shows nothing, so its base goes", unshown, []);

      const gone = await task({ deletedAt: old }), removal = await taskRow(gone.id, { action: "delete", status: "cancelled", errorCode: "conflict-discarded" });
      await expectLeft("a cancelled delete keeps the address of the copy left in the calendar", [removal], [removal]);
      const written = await taskRow(gone.id, { action: "delete", revision: 2, updatedAt: young }), base = await taskRow(gone.id, { action: "create", createdAt: new Date(0) });
      await expectLeft("rows before a younger delete stay", [base, removal, written], [base, removal, written]);
      await db.update(taskOutbox).set({ updatedAt: old }).where(eq(taskOutbox.id, written));
      await expectLeft("a written delete ends them", [base, removal, written], []);
    }

    // The next task change reads its base from the last written row, so that
    // row stays below a younger one, and nothing under it does.
    {
      const ref = (id: string, etag: string) => ({ externalTaskId: id, etag, icalUid: null });
      const written = (id: string, etag: string): Partial<TaskOutboxRow> => ({ externalTaskID: id, resultRef: ref(id, etag) as TaskOutboxRow["resultRef"], remoteSnapshot: { title: etag } as never });
      const rowOf = async (id: string) => (await db.select().from(taskOutbox).where(eq(taskOutbox.id, id)))[0]!;
      const evidence = async (id: string) => { const { ref, projectionBaseline } = await getTaskOutboxPredecessorEvidence(await rowOf(id)); return [ref.externalTaskId, ref.etag, projectionBaseline]; };
      const t = await task(), a = await taskRow(t.id, written("n1", "e1"));
      const b = await taskRow(t.id, { ...written("n1", "e2"), revision: 2, predecessorID: a, updatedAt: young });
      const c = await taskRow(t.id, { status: "pending", revision: 3, predecessorID: b });
      await expectLeft("an open change keeps its history", [a, b, c], [a, b, c]);
      assert.deepEqual(await evidence(c), ["n1", "e2", { title: "e2" }]);
      await db.update(taskOutbox).set({ status: "completed", ...written("n1", "e3"), updatedAt: young }).where(eq(taskOutbox.id, c));
      await expectLeft("the younger rows hold nothing under a written one", [a, b, c], [b, c]);
      const d = await taskRow(t.id, { status: "pending", revision: 4, predecessorID: c });
      assert.deepEqual(await evidence(d), ["n1", "e3", { title: "e3" }]);

      // A younger change that wrote nothing: the written row before it stays.
      const u = await task(), first = await taskRow(u.id, written("n2", "e1")), second = await taskRow(u.id, { ...written("n2", "e2"), revision: 2, predecessorID: first });
      const elsewhere = await taskRow(u.id, { ...written("n3", "e9"), revision: 2, position: 1, externalCalendarLinkID: randomUUID() });
      const idle = await taskRow(u.id, { status: "not-needed", revision: 3, predecessorID: second, updatedAt: young });
      const between = [first, second, elsewhere, idle];
      await expectLeft("exactly the last written row stays", between, [second, idle]);
      const next = await taskRow(u.id, { status: "pending", revision: 4, predecessorID: idle });
      assert.deepEqual(await evidence(next), ["n2", "e2", { title: "e2" }]);

      // A completed row that kept no address is no base: the one below it stays.
      const v = await task(), source = await taskRow(v.id, written("n6", "e1")), bare = await taskRow(v.id, { revision: 2, predecessorID: source });
      const newest = await taskRow(v.id, { status: "not-needed", revision: 3, predecessorID: bare, updatedAt: young });
      await expectLeft("the history stays down to an address", [source, bare, newest], [source, bare, newest]);

      // A cancelled change is no base either, even with the address of an earlier attempt.
      const w = await task(), sent = await taskRow(w.id, written("n7", "e1"));
      const dropped = await taskRow(w.id, { ...written("n7", "e2"), status: "cancelled", errorCode: "conflict-discarded", revision: 2, predecessorID: sent });
      const latest = await taskRow(w.id, { status: "not-needed", revision: 3, predecessorID: sent, updatedAt: young });
      await expectLeft("the written row below a cancelled one stays", [sent, dropped, latest], [sent, dropped, latest]);
      assert.deepEqual(await evidence(await taskRow(w.id, { status: "pending", revision: 4, predecessorID: latest })), ["n7", "e1", { title: "e1" }]);

      // A change made against the version the task showed is a base as well.
      const s = await task(), under = await taskRow(s.id, written("n4", "e1"));
      const base = await taskRow(s.id, { revision: 2, predecessorID: under, externalTaskID: "n4", expectedEtag: '"s"', payload: { task: { id: s.id } as Task, shownBase: true, projectionBaseline: { title: "shown" } } as never });
      const after = await taskRow(s.id, { status: "not-needed", revision: 3, predecessorID: base, updatedAt: young });
      await expectLeft("a shown base ends the history too", [under, base, after], [base, after]);
      const last = await taskRow(s.id, { status: "pending", revision: 4, predecessorID: after });
      assert.deepEqual(await evidence(last), ["n4", '"s"', { title: "shown" }]);

      // Without a written row a missing one is a gap, not an end.
      for (const externalTaskID of [null, "n5"]) {
        const lost = await taskRow((await task()).id, { status: "pending", revision: 2, externalTaskID, predecessorID: randomUUID() });
        await assert.rejects(evidence(lost), TaskOutboxPredecessorError);
      }
      await db.delete(taskOutbox);
    }

    // The text of a deleted task goes with its last delivery row.
    {
      const [plain, fresh, waiting, copied, alive] = await Promise.all([task({ deletedAt: old }), task({ deletedAt: young }), task({ deletedAt: old }), task({ deletedAt: old }), task()]);
      await taskRow(plain.id, { action: "delete" });
      await taskRow(waiting.id, { action: "delete", status: "retry" });
      await db.insert(externalTasks).values({ provider: "google", taskID: copied.id, calendarID: home.id, externalCalendarID: "fixture-home", externalTaskID: "still-there", etag: '"1"' });
      await purgeFinishedRecords(limit);
      const ids = [plain, fresh, waiting, copied, alive].map(row => row.id);
      assert.deepEqual((await db.select({ id: tasks.id }).from(tasks).where(inArray(tasks.id, ids))).map(row => row.id).sort(), ids.slice(1).sort());
    }

    // Outlook moves: their journal holds event content.
    {
      const child = await event(), childRow = await eventRow(child.id);
      const move = async (status: "preview" | "running" | "completed" | "stopped", at: Date, items: unknown[] = []) => {
        const id = randomUUID();
        await db.insert(outlookMoves).values({ id, actorID: owner, calendarID: home.id, linkID: link!.id, eventID: child.id, masterID: id, status,
          journal: { items } as never, expiresAt: status === "preview" ? at : limit, updatedAt: at });
        return id;
      };
      const running = await move("running", old, [{ operationID: childRow }]), stopped = await move("stopped", old), recent = await move("completed", young), openPreview = await move("preview", young);
      await move("completed", old); await move("preview", old);
      const writer = await event();
      const writing = await eventRow(writer.id, { status: "retry", payload: { event: { id: writer.id } as Event, graphOccurrenceContent: { bulkMove: { operationID: stopped } } } as unknown as EventOutboxRow["payload"] });
      const moves = async () => (await db.select({ id: outlookMoves.id }).from(outlookMoves)).map(row => row.id).sort();
      await expectLeft("a running move keeps its rows", [childRow, writing], [childRow, writing]);
      assert.deepEqual(await moves(), [running, stopped, recent, openPreview].sort());
      await db.update(eventOutbox).set({ status: "completed", updatedAt: old }).where(eq(eventOutbox.id, writing));
      await db.update(outlookMoves).set({ status: "completed", updatedAt: old }).where(eq(outlookMoves.id, running));
      await expectLeft("an ended move keeps nothing", [childRow, writing], []);
      assert.deepEqual(await moves(), [recent, openPreview].sort());
    }

    // A repeated request, right before and right after its key goes.
    {
      const native = await createCalendar({ creatorID: owner, name: "Native", color: "#112233" });
      const options = (expectedRevision: number) => ({ actorID: owner, mutationID: randomUUID(), expectedRevision });
      const keysAt = async (at: Date) => { await db.update(taskMutations).set({ createdAt: at }); await db.update(eventScopeOperations).set({ createdAt: at }); await purgeFinishedRecords(limit); };
      const count = async () => (await db.select().from(tasks).where(eq(tasks.calendarID, native.id))).length;
      const create = { id: randomUUID(), creatorID: owner, calendarID: native.id, title: "Once" }, createKey = { actorID: owner, mutationID: randomUUID() };
      await createTask(create, createKey);
      const edit = options(1); await updateTask(create.id, { title: "Twice" }, edit);
      const copy = options(2), copyID = randomUUID(); await forkTask(create.id, { id: copyID, calendarID: native.id }, copy);
      assert.equal(await count(), 2);

      const master = await event({ originCalendarID: native.id, recurrence: "RRULE:FREQ=DAILY;COUNT=4" });
      await db.insert(calendarEvents).values({ eventID: master.id, calendarID: native.id });
      const split = { operationID: randomUUID(), expectedRevision: 1, scope: "following", originalStart: { kind: "instant", value: "2026-03-30T07:00:00.000Z" }, expectedOccurrenceRevision: null, action: "update", patch: { title: "Future" } };
      const saved = await applyLocalEventScope(master.id, owner, split); assert.equal(saved.status, "saved");
      const series = async () => (await db.select({ id: calendarEvents.eventID }).from(calendarEvents).where(eq(calendarEvents.calendarID, native.id))).length;
      const eventsBefore = await series();

      await keysAt(young);
      await assert.rejects(createTask(create, createKey), DuplicateTaskMutationError);
      await assert.rejects(updateTask(create.id, { title: "Twice" }, edit), DuplicateTaskMutationError);
      await assert.rejects(forkTask(create.id, { id: randomUUID(), calendarID: native.id }, copy), DuplicateTaskMutationError);
      assert.equal((await applyLocalEventScope(master.id, owner, split)).status, "replayed");

      await keysAt(old);
      assert.equal(await getTaskMutationReceipt(owner, createKey.mutationID), undefined);
      assert.equal(await getTaskMutationReceipt(owner, edit.mutationID), undefined);
      assert.equal((await db.select().from(eventScopeOperations)).length, 0);
      await assert.rejects(createTask(create, createKey), "the task's own ID refuses a second create");
      assert.equal(await updateTask(create.id, { title: "Twice" }, edit), null);
      assert.equal((await applyLocalEventScope(master.id, owner, split)).status, "conflict");
      assert.deepEqual(await getTaskForkReplay(create.id, native.id, copy), { kind: "committed", taskID: copyID, revision: 1 }, "a copy's key stays while the request could still copy");
      await assert.rejects(forkTask(create.id, { id: randomUUID(), calendarID: native.id }, copy), DuplicateTaskMutationError);
      assert.equal(await count(), 2); assert.equal(await series(), eventsBefore);

      await updateTask(create.id, { title: "Moved on" }, options(2));
      await keysAt(old);
      assert.equal(await getTaskForkReplay(create.id, native.id, copy), null);
      assert.equal(await forkTask(create.id, { id: randomUUID(), calendarID: native.id }, copy), null, "the source's revision refuses it from now on");
      assert.equal(await count(), 2);

      const gone = { ...create, id: randomUUID() }, goneKey = options(1);
      await createTask(gone, { actorID: owner, mutationID: randomUUID() });
      await forkTask(gone.id, { id: randomUUID(), calendarID: native.id }, goneKey);
      await db.update(tasks).set({ deletedAt: young }).where(eq(tasks.id, gone.id)); await keysAt(old);
      assert.equal(await getTaskMutationReceipt(owner, goneKey.mutationID), undefined, "a deleted source at the same revision cannot be copied again, so the key goes");

      // A deleted task keeps refusing its own create for as long as the key would have.
      await removeTask(create.id, options(3));
      await db.update(tasks).set({ deletedAt: young }).where(eq(tasks.id, create.id)); await keysAt(old);
      await assert.rejects(createTask(create, createKey));
    }

    // A change being saved right now: the cleanup does not wait for it and does not cut its base away.
    {
      const e = await event(), t = await task(), ids = [await eventRow(e.id), await taskRow(t.id)];
      await db.transaction(async tx => {
        await tx.select().from(events).where(eq(events.id, e.id)).for("update");
        await tx.select().from(tasks).where(eq(tasks.id, t.id)).for("update");
        await expectLeft("a busy history is left alone", ids, ids);
      });
      await expectLeft("and goes in the next run", ids, []);
    }

    // Two cleanups at once, over more than one batch: no error, no row counted twice.
    {
      const total = 250, ids: string[] = [];
      for (let at = 0; at < total; at++) ids.push(await eventRow((await event()).id), await taskRow((await task()).id));
      const waiting = await event(); const base = await eventRow(waiting.id), open = await eventRow(waiting.id, { revision: 2, status: "retry", predecessorID: base });
      const runs = await Promise.all([purgeFinishedRecords(limit), purgeFinishedRecords(limit)]);
      assert.equal(runs[0].eventDeliveries + runs[1].eventDeliveries + runs[0].taskDeliveries + runs[1].taskDeliveries, ids.length - (await left(ids)).length);
      await expectLeft("everything finished is gone after the next run", [...ids, base, open], [base, open]);
      const again = await purgeFinishedRecords(limit);
      assert.deepEqual([again.eventDeliveries, again.taskDeliveries], [0, 0]);
    }

    // The search for finished rows can use its index.
    for (const table of ["event_outbox", "task_outbox"]) await db.transaction(async tx => {
      await tx.execute(sql`set local enable_seqscan = off`);
      const plan = JSON.stringify((await tx.execute(sql`explain (format json) select id from ${sql.raw(table)} where status in ('completed', 'not-needed', 'cancelled') and updated_at < ${limit.toISOString()}::timestamp`)).rows);
      assert.ok(plan.includes(`${table}_finished_idx`), `${table}: ${plan}`);
    });
  } finally {
    await closeDb?.();
    try { if (created) await dropIdleDatabase((text, values) => admin.query(text, values), databaseName); } finally { await admin.end(); }
  }
  console.log("Finished records: statuses, age limit, dependent rows, order, repeated requests, running moves, busy and concurrent cleanups: OK");
}

main().catch(error => { console.error(error); process.exitCode = 1; });
