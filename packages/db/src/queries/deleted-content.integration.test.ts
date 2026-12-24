import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import { eq, inArray, sql } from "drizzle-orm";
import { Pool } from "pg";
import type { Event, Task } from "@musubi/types";
// Test support shared with the reference conformance; pg is the only port it uses.
import { dropIdleDatabase } from "../../../../apps/sync-reference/conformance/sessions.mjs";
import type { EventOutboxIntent, EventOutboxRow } from "./event-outbox";
import type { TaskOutboxIntent, TaskOutboxRow } from "./task-outbox";

/** In every text of the fixture, so that a search finds whatever is left. */
const MARK = "PRIVATE";

// The cleanup reads every row of its tables, so it gets a database of its own.
async function main() {
  assert.equal(process.env.ENVIRONMENT, "test", "Use a disposable test database");
  const adminUrl = process.env.DATABASE_URL; assert(adminUrl, "Explicit disposable PostgreSQL URL required");
  const databaseName = `deleted_content_${randomUUID().replaceAll("-", "")}`, databaseUrl = new URL(adminUrl); databaseUrl.pathname = `/${databaseName}`;
  const admin = new Pool({ connectionString: adminUrl, max: 1 });
  let created = false, closeDb: (() => Promise<void>) | undefined;
  try {
    await admin.query(`CREATE DATABASE "${databaseName}"`); created = true;
    process.env.DATABASE_URL = databaseUrl.href;
    const { db, account, user, events, eventShares, tasks, externalCalendars, externalEvents, externalTasks, eventOutbox, taskOutbox,
      outlookMoves, createCalendar, saveCaldavAccount, purgeFinishedRecords, removeDeletedContent } = await import("..");
    closeDb = () => db.$client.end();
    const { config } = await import("@musubi/config");
    const { admitEventOperationInTransaction, admitTaskOperationInTransaction } = await import("./operation-admission");
    const { decodeEventOutboxOperation, decodeTaskOutboxOperation } = await import("./outbox-operation");
    const { migrateDatabase } = await import("../migrate");
    await migrateDatabase();
    config.api.syncOperationV1EncoderEnabled = true;

    const limit = new Date("2026-06-01T12:00:00.000Z"), old = new Date(limit.getTime() - 1), young = limit;
    const owner = `deleted-${randomUUID()}`;
    await db.insert(user).values({ id: owner, name: "Owner", email: `${owner}@example.test` });
    const providers = ["google", "microsoft", "caldav"] as const;
    type Provider = typeof providers[number];
    const links = {} as Record<Provider, typeof externalCalendars.$inferSelect>;
    for (const provider of providers) {
      const calendar = await createCalendar({ creatorID: owner, name: provider, color: "#112233" });
      let accountID = `fixture-${provider}`;
      if (provider === "caldav") accountID = (await saveCaldavAccount(owner, "https://dav.example.test/", "fixture", "sealed")).id;
      else await db.insert(account).values({ id: randomUUID(), userId: owner, providerId: provider, accountId: accountID, accessToken: "a", refreshToken: "r" });
      [links[provider]] = await db.insert(externalCalendars).values({ calendarID: calendar.id, provider, userID: owner, accountID,
        externalCalendarID: provider === "caldav" ? "https://dav.example.test/home/" : `home-${provider}`, supportsTasks: true }).returning() as [typeof externalCalendars.$inferSelect];
    }

    const start = new Date("2026-03-28T09:00:00.000Z"), end = new Date("2026-03-28T10:00:00.000Z");
    const event = async (values: Partial<typeof events.$inferInsert> = {}, provider: Provider = "google") => {
      const [row] = await db.insert(events).values({ id: randomUUID(), creatorID: owner, originCalendarID: links[provider].calendarID, organizer: `${MARK} organizer`, title: `${MARK} title`,
        description: `${MARK} notes`, location: `${MARK} place`, url: `https://${MARK}.example.test/`, color: "#112233", start, end, deletedAt: old, ...values }).returning();
      return row!;
    };
    const wire = (row: typeof events.$inferSelect, provider: Provider): Event => ({ ...row, calendars: [links[provider].calendarID],
      attendees: [{ email: `${MARK}@example.test`, name: `${MARK} guest`, status: "yes" }] }) as unknown as Event;
    const target = (provider: Provider) => ({ actorID: owner, mutationID: randomUUID(), position: 0, calendarID: links[provider].calendarID, externalCalendarLinkID: links[provider].id,
      provider, userID: owner, accountID: links[provider].accountID, externalCalendarID: links[provider].externalCalendarID });
    const address = (provider: Provider) => provider === "caldav" ? `https://dav.example.test/home/${randomUUID()}.ics` : `native-${randomUUID()}`;
    const eventRow = async (row: typeof events.$inferSelect, values: Partial<EventOutboxRow> = {}, provider: Provider = "google") => {
      const id = values.id ?? randomUUID();
      await db.insert(eventOutbox).values({ ...target(provider), id, eventID: row.id, revision: row.revision, action: "delete", externalEventID: address(provider), expectedEtag: '"v1"',
        status: "blocked", errorCode: "provider-write-denied", payload: { event: wire(row, provider), patch: { title: `${MARK} patch` } }, createdAt: old, updatedAt: old, ...values });
      return id;
    };
    const task = async (values: Partial<typeof tasks.$inferInsert> = {}, provider: Provider = "google") => {
      const [row] = await db.insert(tasks).values({ id: randomUUID(), creatorID: owner, calendarID: links[provider].calendarID, originCalendarID: links[provider].calendarID, title: `${MARK} title`,
        description: `${MARK} notes`, url: `https://${MARK}.example.test/`, due: start, deletedAt: old, ...values }).returning();
      return row!;
    };
    const taskRow = async (row: typeof tasks.$inferSelect, values: Partial<TaskOutboxRow> = {}, provider: Provider = "google") => {
      const id = values.id ?? randomUUID();
      await db.insert(taskOutbox).values({ ...target(provider), id, taskID: row.id, revision: row.revision, action: "delete", externalTaskID: address(provider), expectedEtag: '"v1"', providerAccessRevision: 0,
        status: "blocked", errorCode: "provider-write-denied", payload: { task: row as unknown as Task }, createdAt: old, updatedAt: old, ...values });
      return id;
    };
    const eventOf = async (id: string) => (await db.select().from(eventOutbox).where(eq(eventOutbox.id, id)))[0]!;
    const taskOf = async (id: string) => (await db.select().from(taskOutbox).where(eq(taskOutbox.id, id)))[0]!;
    const tables = (await db.execute<{ name: string }>(sql`select tablename as name from pg_tables where schemaname = 'public' order by 1`)).rows.map(row => row.name);
    const everything = async () => Object.fromEntries(await Promise.all(tables.map(async name =>
      [name, (await db.execute<{ row: string }>(sql`select to_jsonb(t)::text as row from ${sql.identifier(name)} t order by 1`)).rows.map(row => row.row)] as const))) as Record<string, string[]>;
    const holding = async () => Object.entries(await everything()).flatMap(([name, rows]) => rows.filter(row => row.includes(MARK)).map(row => `${name}: ${row}`));
    const reset = async () => { for (const table of [outlookMoves, eventOutbox, taskOutbox, events, tasks]) await db.delete(table); };

    // Every provider and action: no text anywhere, and the operation still reads as the same operation.
    {
      const eventIDs: string[] = [], taskIDs: string[] = [];
      for (const provider of providers) for (const action of ["create", "update", "delete"] as const) {
        const resource = action === "create" ? null : address(provider);
        const e = await event({}, provider), t = await task({}, provider), eventIntent = target(provider), taskIntent = target(provider);
        const plain = { ...wire(e, provider), attendees: [] } as Event;
        const [eventID, taskID] = [randomUUID(), randomUUID()], icalUid = provider === "caldav" && resource ? `uid-${randomUUID()}` : null;
        const [eventPayload, taskPayload] = await db.transaction(async tx => [
          await admitEventOperationInTransaction(tx, plain, { ...eventIntent, id: eventID, eventID: e.id, externalEventID: resource, icalUid, action, payload: { event: plain, ...(action === "update" ? { patch: { title: `${MARK} title` } } : {}) } } as EventOutboxIntent, null),
          await admitTaskOperationInTransaction(tx, t as unknown as Task, { ...taskIntent, id: taskID, taskID: t.id, externalTaskID: resource, icalUid, action, payload: { task: t as unknown as Task } } as unknown as TaskOutboxIntent, null),
        ] as const);
        eventIDs.push(await eventRow(e, { ...eventIntent, id: eventID, action, externalEventID: resource, icalUid, payload: eventPayload, remoteSnapshot: wire(e, provider) as never }, provider));
        // A write that began saved its target, its base and what separates them.
        const written = taskPayload.operationEnvelope!.admittedProjection.data as Record<string, unknown>, base = action === "create" ? null : { ...written, title: `${MARK} earlier`, description: `${MARK} earlier` };
        taskPayload.dispatchProjection = { version: 1, projection: written, baseline: base,
          patch: base ? Object.fromEntries(Object.entries(written).filter(([key, value]) => !isDeepStrictEqual(value, (base as Record<string, unknown>)[key]))) : written };
        taskIDs.push(await taskRow(t, { ...taskIntent, id: taskID, action, externalTaskID: resource, icalUid, payload: taskPayload, remoteSnapshot: t as never }, provider));
      }
      const before = [await Promise.all(eventIDs.map(eventOf)), await Promise.all(taskIDs.map(taskOf))] as const;
      for (const row of before[0]) assert.equal(decodeEventOutboxOperation(row).kind, "pinned-v1", `${row.provider} ${row.action}`);
      for (const row of before[1]) assert.equal(decodeTaskOutboxOperation(row).kind, "pinned-v1", `${row.provider} ${row.action}`);
      const done = await removeDeletedContent(limit);
      assert.deepEqual(done, { events: 9, tasks: 9, unreadable: [] });
      assert.deepEqual(await holding(), []);
      const identity = (decoded: ReturnType<typeof decodeEventOutboxOperation> | ReturnType<typeof decodeTaskOutboxOperation>) => {
        assert.equal(decoded.kind, "pinned-v1"); if (decoded.kind !== "pinned-v1") throw new Error("unreachable");
        const { admittedProjection: _projection, nativePlan: _plan, ...rest } = decoded.envelope; return rest;
      };
      for (const row of before[0]) {
        const now = await eventOf(row.id);
        assert.deepEqual(identity(decodeEventOutboxOperation(now)), identity(decodeEventOutboxOperation(row)));
        assert.deepEqual({ ...now, payload: null, remoteSnapshot: null }, { ...row, payload: null, remoteSnapshot: null }, "address, version, status and times stay");
        assert.equal(now.payload.contentRemoved, true); assert.deepEqual(new Date(now.payload.event.start), start);
      }
      for (const row of before[1]) {
        const now = await taskOf(row.id);
        assert.deepEqual(identity(decodeTaskOutboxOperation(now)), identity(decodeTaskOutboxOperation(row)));
        assert.deepEqual({ ...now, payload: null, remoteSnapshot: null }, { ...row, payload: null, remoteSnapshot: null });
        assert.equal(now.payload.contentRemoved, true); assert.ok(now.payload.dispatchProjection, "that a write began stays known");
      }
      const first = await everything();
      assert.deepEqual(await removeDeletedContent(limit), { events: 0, tasks: 0, unreadable: [] });
      assert.deepEqual(await everything(), first, "a second run changes nothing");
      await reset();
    }

    // Every status, also of an earlier change, and the text beside the rows.
    {
      const statuses = ["pending", "completed", "not-needed", "conflict", "not-written", "unconfirmed", "retry", "blocked", "cancelled"] as const;
      for (const status of statuses) {
        const e = await event(), t = await task();
        await eventRow(e, { status, action: "update", errorCode: null }); await taskRow(t, { status, action: "update", errorCode: null });
        await db.insert(externalEvents).values({ provider: "google", eventID: e.id, calendarID: links.google.calendarID, externalCalendarID: "home-google", externalEventID: `native-${e.id}`,
          providerState: { title: `${MARK} baseline`, organizer: { email: `${MARK}@example.test`, name: MARK } } as never });
        await db.insert(externalTasks).values({ provider: "google", taskID: t.id, calendarID: links.google.calendarID, externalCalendarID: "home-google", externalTaskID: `native-${t.id}`,
          projectionBaseline: { title: `${MARK} baseline` } as never });
      }
      const e = await event();
      await db.insert(eventShares).values({ eventID: e.id, token: "share", mode: "public", theme: { label: MARK }, content: { title: MARK }, createdBy: owner } as never);
      const specials = {
        rsvp: { rsvp: { attendees: [{ email: `${MARK}@example.test` }], comment: MARK } },
        organizer: { organizer: { request: { attendees: [{ email: `${MARK}@example.test`, name: MARK }], message: MARK } } },
        graphSeriesDeletion: { graphSeriesDeletion: { baseline: { title: MARK, body: { contentType: "html", content: MARK } }, before: MARK } },
        caldavSeriesDeletion: { caldavSeriesDeletion: { before: `BEGIN:VCALENDAR\r\nSUMMARY:${MARK}\r\nEND:VCALENDAR`, baseline: { title: MARK, ref: { externalId: "x", etag: '"v1"' } } } },
        unknown: { someFutureRecord: { anything: { deep: [MARK] } } },
      };
      for (const special of Object.values(specials)) await eventRow(await event(), { payload: { event: wire(e, "google"), ...special } as never });
      assert.deepEqual((await removeDeletedContent(limit)).unreadable, []);
      assert.deepEqual(await holding(), []);
      await reset();
    }

    // Rows whose event or task is gone.
    {
      const e = await event(), t = await task(), id = await eventRow(e), taskID = await taskRow(t), late = await event(), lateID = await eventRow(late, { createdAt: young });
      await db.delete(events); await db.delete(tasks);
      assert.deepEqual((await removeDeletedContent(limit)).unreadable, []);
      assert.equal((await eventOf(id)).payload.contentRemoved, true); assert.equal((await taskOf(taskID)).payload.contentRemoved, true);
      assert.equal((await eventOf(lateID)).payload.contentRemoved, undefined, "a row younger than the limit keeps its text");
      await reset();
    }

    // The age limit from both sides, and what is not deleted at all.
    {
      for (const deletedAt of [young, null]) { await eventRow(await event({ deletedAt })); await taskRow(await task({ deletedAt })); }
      const before = await everything();
      assert.deepEqual(await removeDeletedContent(limit), { events: 0, tasks: 0, unreadable: [] });
      assert.deepEqual(await everything(), before);
      assert.deepEqual(await removeDeletedContent(new Date(limit.getTime() + 1)), { events: 1, tasks: 1, unreadable: [] });
      assert.equal((await db.select().from(events).where(eq(events.title, ""))).length, 1); assert.equal((await db.select().from(tasks).where(eq(tasks.title, ""))).length, 1);
      await reset();
    }

    // A delivery that runs, or an event somebody holds, is left for the next run.
    {
      const e = await event(), t = await task(), running = { status: "attempting" as const, leaseToken: randomUUID(), leaseUntil: new Date(Date.now() + 60_000), attempts: 1 };
      const id = await eventRow(e, running), taskID = await taskRow(t, running);
      assert.deepEqual(await removeDeletedContent(limit), { events: 0, tasks: 0, unreadable: [] });
      assert.ok((await eventOf(id)).payload.event.title.includes(MARK));
      const idle = { status: "unconfirmed" as const, leaseToken: null, leaseUntil: null };
      await db.update(eventOutbox).set(idle).where(eq(eventOutbox.id, id)); await db.update(taskOutbox).set(idle).where(eq(taskOutbox.id, taskID));
      await db.transaction(async tx => {
        await tx.select().from(events).where(eq(events.id, e.id)).for("update"); await tx.select().from(tasks).where(eq(tasks.id, t.id)).for("update");
        assert.deepEqual(await removeDeletedContent(limit), { events: 0, tasks: 0, unreadable: [] });
      });
      assert.deepEqual(await removeDeletedContent(limit), { events: 1, tasks: 1, unreadable: [] });
      assert.deepEqual(await holding(), []);
      await reset();
    }

    // Series: an occurrence waits for an open change of the whole series that stays, and an Outlook delete in a living series does not.
    {
      const master = await event({ deletedAt: null, recurrence: "RRULE:FREQ=DAILY;COUNT=3" }), child = await event({ seriesID: master.id, originalStart: { kind: "instant", value: start.toISOString() } });
      const id = await eventRow(child), open = await eventRow(master, { action: "update", payload: { event: wire(master, "google"), caldavSeries: {} } as never });
      assert.deepEqual((await removeDeletedContent(limit)).unreadable, []);
      assert.equal((await eventOf(id)).payload.contentRemoved, undefined);
      await db.update(eventOutbox).set({ status: "completed" }).where(eq(eventOutbox.id, open));
      assert.deepEqual((await removeDeletedContent(limit)).unreadable, []);
      assert.equal((await eventOf(id)).payload.contentRemoved, true);
      assert.equal((await eventOf(open)).payload.contentRemoved, undefined, "the living series keeps its text");
      const lease = { status: "attempting" as const, errorCode: null, leaseToken: randomUUID(), leaseUntil: new Date(Date.now() + 60_000) };
      const outlook = await eventRow(master, { ...lease, payload: { event: wire(master, "google"), graphSeriesDeletion: { baseline: { title: MARK } } } as never });
      const running = await eventOf(outlook);
      assert.deepEqual(await removeDeletedContent(limit), { events: 0, tasks: 0, unreadable: [] });
      assert.deepEqual(await eventOf(outlook), running, "a delete that is being written keeps what it writes");
      await db.update(eventOutbox).set({ status: "blocked", leaseToken: null, leaseUntil: null }).where(eq(eventOutbox.id, outlook));
      assert.deepEqual((await removeDeletedContent(limit)).unreadable, []);
      assert.ok(!JSON.stringify(await eventOf(outlook)).includes(MARK));
      await reset();
    }

    // A disconnected calendar: its last change stays to say so, without text,
    // also when the event or task lives on in another calendar.
    for (const uncertain of [false, true]) {
      const e = await event({ deletedAt: null }), t = await task({ deletedAt: null });
      const cut = { action: "update" as const, errorCode: "destination-disconnected" as const, uncertain };
      const id = await eventRow(e, { ...cut, status: "cancelled" }), taskID = await taskRow(t, { ...cut, status: "blocked" });
      const recent = [await eventRow(e, { ...cut, status: "cancelled", updatedAt: young }), await taskRow(t, { ...cut, status: "blocked", updatedAt: young })];
      assert.deepEqual(await removeDeletedContent(limit), { events: 1, tasks: 1, unreadable: [] });
      const [now, taskNow] = [await eventOf(id), await taskOf(taskID)];
      assert.ok(!JSON.stringify([now, taskNow]).includes(MARK));
      assert.deepEqual([now.status, now.errorCode, now.uncertain, taskNow.status, taskNow.errorCode], ["cancelled", cut.errorCode, uncertain, "blocked", cut.errorCode]);
      assert.equal((await eventOf(recent[0]!)).payload.contentRemoved, undefined); assert.equal((await taskOf(recent[1]!)).payload.contentRemoved, undefined);
      assert.equal((await db.select().from(events).where(eq(events.id, e.id)))[0]!.title, e.title); assert.equal((await db.select().from(tasks).where(eq(tasks.id, t.id)))[0]!.title, t.title);
      assert.deepEqual(await removeDeletedContent(limit), { events: 0, tasks: 0, unreadable: [] });
      await reset();
    }

    // The journal of an Outlook move that somebody works on is left alone.
    {
      const e = await event(), id = randomUUID();
      await db.insert(outlookMoves).values({ id, eventID: e.id, actorID: owner, calendarID: links.google.calendarID, linkID: links.google.id, masterID: "master", expiresAt: young, status: "running",
        journal: { items: [], title: MARK }, leaseToken: randomUUID(), leaseUntil: new Date(Date.now() + 60_000) } as never);
      const journal = async () => JSON.stringify((await db.select().from(outlookMoves).where(eq(outlookMoves.id, id)))[0]!.journal);
      const before = await journal();
      await removeDeletedContent(limit); assert.equal(await journal(), before, "leased");
      await db.update(outlookMoves).set({ leaseUntil: new Date(Date.now() - 60_000) }).where(eq(outlookMoves.id, id));
      await removeDeletedContent(limit); assert.ok(!(await journal()).includes(MARK), "the lease ended");
      await reset();
    }

    // The halves of an open CalDAV split are written from one plan.
    // The deleted half waits for the other also when its own row has finished.
    for (const status of ["blocked", "completed"] as const) {
      const [a, b] = [await event(), await event({ deletedAt: null })], [source, creation] = [randomUUID(), randomUUID()];
      const payload = (row: typeof a) => ({ event: wire(row, "caldav"), caldavSplit: { sourceOperationID: source, creationOperationID: creation } }) as never;
      await eventRow(a, { id: source, status, payload: payload(a) }, "caldav"); await eventRow(b, { id: creation, action: "create", externalEventID: null, payload: payload(b) }, "caldav");
      assert.deepEqual((await removeDeletedContent(limit)).unreadable, []);
      assert.equal((await eventOf(source)).payload.contentRemoved, undefined, "one half stays");
      await db.update(events).set({ deletedAt: old }).where(eq(events.id, b.id));
      assert.deepEqual((await removeDeletedContent(limit)).unreadable, []);
      assert.deepEqual(await holding(), [], "both halves deleted");
      await reset();
    }

    // Rows that cannot be read stay whole and are named; everything else goes on.
    {
      const broken = await event(), brokenTask = await task();
      const bad = await eventRow(broken, { payload: { event: { id: broken.id, title: MARK, start: "never" } } as never }), badTask = await taskRow(brokenTask, { payload: { task: { title: MARK } } as never });
      const fine = await eventRow(await event()), fineTask = await taskRow(await task());
      const saved = [await eventOf(bad), await taskOf(badTask)];
      const result = await removeDeletedContent(limit);
      assert.deepEqual(result.unreadable.map(row => [row.table, row.id]), [["event_outbox", bad], ["task_outbox", badTask]]);
      assert.ok(result.unreadable.every(row => row.error instanceof Error));
      assert.deepEqual([await eventOf(bad), await taskOf(badTask)], saved);
      assert.equal((await eventOf(fine)).payload.contentRemoved, true); assert.equal((await taskOf(fineTask)).payload.contentRemoved, true);
      await reset();

      // The purge: a reference that is no id holds its event, not the others.
      const finished = { status: "completed" as const, errorCode: null };
      const odd = await event(), oddDone = await eventRow(odd, finished), oddOpen = await eventRow(odd, { payload: { event: wire(odd, "google"), caldavSplit: { sourceOperationID: "not-an-id" } } as never });
      const list = await event(), listRow = await eventRow(list, { ...finished, payload: { event: wire(list, "google"), resolution: { replacedOperationIDs: "not-a-list" } } as never });
      const mover = await event({ deletedAt: null }), moverRow = await eventRow(mover, finished), move = randomUUID();
      await db.insert(outlookMoves).values({ id: move, eventID: mover.id, actorID: owner, calendarID: links.google.calendarID, linkID: links.google.id, masterID: "master", expiresAt: young, status: "running", journal: { items: [{ operationID: "not-an-id" }] } } as never);
      const other = await eventRow(await event(), finished), otherTask = await taskRow(await task(), finished);
      const purged = await purgeFinishedRecords(limit);
      assert.deepEqual(purged.unreadable.map(row => `${row.table} ${row.id}`).sort(), [`event_outbox ${oddOpen}`, `event_outbox ${listRow}`, `outlook_moves ${move}`].sort());
      assert.deepEqual((await db.select({ id: eventOutbox.id }).from(eventOutbox).where(inArray(eventOutbox.id, [oddDone, oddOpen, listRow, moverRow, other]))).map(row => row.id).sort(), [oddDone, oddOpen, listRow, moverRow].sort());
      assert.equal(await taskOf(otherTask), undefined);
      await reset();
    }

    // More than one batch, and two runs at once.
    {
      for (let at = 0; at < 120; at++) { await eventRow(await event()); await taskRow(await task()); }
      const runs = await Promise.all([removeDeletedContent(limit), removeDeletedContent(limit)]), rest = await removeDeletedContent(limit);
      assert.deepEqual([...runs, rest].flatMap(run => run.unreadable), []);
      assert.equal([...runs, rest].reduce((sum, run) => sum + run.events, 0), 120); assert.equal([...runs, rest].reduce((sum, run) => sum + run.tasks, 0), 120);
      assert.deepEqual(await holding(), []);
    }
  } finally {
    await closeDb?.();
    try { if (created) await dropIdleDatabase((text, values) => admin.query(text, values), databaseName); } finally { await admin.end(); }
  }
  console.log("Deleted content: every provider and action, statuses, age limit, busy rows, series, splits, unreadable rows, concurrent runs: OK");
}

main().catch(error => { console.error(error); process.exitCode = 1; });
