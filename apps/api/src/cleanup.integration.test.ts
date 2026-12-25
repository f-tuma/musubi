import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { Pool } from "pg";
// Test support shared with the reference conformance; pg is the only port it uses.
import { dropIdleDatabase } from "../../sync-reference/conformance/sessions.mjs";

// The cleanup reads every row of its tables, so it gets a database of its own.
async function main() {
  assert.equal(process.env.ENVIRONMENT, "test", "Use a disposable test database");
  const adminUrl = process.env.DATABASE_URL; assert(adminUrl, "Explicit disposable PostgreSQL URL required");
  const databaseName = `cleanup_${randomUUID().replace(/-/g, "")}`, databaseUrl = new URL(adminUrl); databaseUrl.pathname = `/${databaseName}`;
  const admin = new Pool({ connectionString: adminUrl, max: 1 });
  let created = false, closeDb: (() => Promise<void>) | undefined;
  try {
    await admin.query(`CREATE DATABASE "${databaseName}"`); created = true;
    process.env.DATABASE_URL = databaseUrl.href;
    const { createCalendar, db, eventOutbox, events, externalCalendars, taskMutations, taskOutbox, tasks, user } = await import("@musubi/db");
    closeDb = () => db.$client.end();
    const { logger } = await import("@musubi/config");
    const { cleanupExpired } = await import("./cleanup");
    const { migrateDatabase } = await import("@musubi/db/migrate");
    await migrateDatabase();

    const day = 24 * 60 * 60 * 1000, old = new Date(Date.now() - 30 * day - 60_000), young = new Date(Date.now() - 30 * day + 60_000);
    const owner = `cleanup-${randomUUID()}`;
    await db.insert(user).values({ id: owner, name: "Owner", email: `${owner}@example.test` });
    const home = await createCalendar({ creatorID: owner, name: "Home", color: "#112233" });
    const [link] = await db.insert(externalCalendars).values({ calendarID: home.id, provider: "google", userID: owner, accountID: "fixture", externalCalendarID: "home", supportsTasks: true }).returning();
    const text = "PRIVATE", start = new Date("2026-03-28T09:00:00.000Z"), end = new Date("2026-03-28T10:00:00.000Z");
    const target = () => ({ id: randomUUID(), actorID: owner, mutationID: randomUUID(), position: 0, calendarID: home.id, externalCalendarLinkID: link!.id, provider: "google", userID: owner, accountID: "fixture", externalCalendarID: "home" });
    const eventRow = async (at: Date, status: "completed" | "blocked", payload?: object) => {
      const [event] = await db.insert(events).values({ id: randomUUID(), creatorID: owner, originCalendarID: home.id, organizer: "", title: text, color: "#112233", start, end, deletedAt: status === "blocked" ? at : null }).returning();
      const row = { ...target(), eventID: event!.id, revision: 1, action: "delete" as const, externalEventID: "native", status, payload: (payload ?? { event: { ...event, calendars: [home.id] } }) as never, createdAt: at, updatedAt: at };
      await db.insert(eventOutbox).values(row); return row.id;
    };
    const taskRow = async (at: Date, status: "completed" | "blocked") => {
      const [task] = await db.insert(tasks).values({ id: randomUUID(), creatorID: owner, calendarID: home.id, originCalendarID: home.id, title: text, deletedAt: status === "blocked" ? at : null }).returning();
      const row = { ...target(), taskID: task!.id, revision: 1, action: "delete" as const, externalTaskID: "native", providerAccessRevision: 0, status, payload: { task } as never, createdAt: at, updatedAt: at };
      await db.insert(taskOutbox).values(row);
      await db.insert(taskMutations).values({ actorID: owner, mutationID: row.mutationID, taskID: task!.id, revision: 1, operation: "delete", createdAt: at }); return row.id;
    };
    const rows = async () => new Map([...await db.select().from(eventOutbox), ...await db.select().from(taskOutbox)].map(row => [row.id, JSON.stringify(row.payload)]));

    const done = [await eventRow(old, "completed"), await taskRow(old, "completed")], recent = [await eventRow(young, "completed"), await taskRow(young, "completed")];
    const open = [await eventRow(old, "blocked"), await taskRow(old, "blocked")], recentOpen = [await eventRow(young, "blocked"), await taskRow(young, "blocked")];
    await cleanupExpired();
    let now = await rows();
    assert.deepEqual([...now.keys()].sort(), [...recent, ...open, ...recentOpen].sort(), "finished rows older than 30 days go");
    assert.equal((await db.select().from(taskMutations)).length, 2, "request keys go after 30 days");
    for (const id of open) assert.ok(!now.get(id)!.includes(text), "an unfinished row of a deleted item loses its text");
    for (const id of [...recent, ...recentOpen]) assert.ok(now.get(id)!.includes(text));

    // One row that cannot be read: named in the log, kept, and the run fails after everything else is done.
    const broken = await eventRow(old, "blocked", { event: { title: text, start: "never" } }), later = [await eventRow(old, "completed"), await taskRow(old, "completed"), await eventRow(old, "blocked"), await taskRow(old, "blocked")];
    const logged: [string, Record<string, unknown>][] = [], write = logger.error;
    logger.error = ((message: string, fields: Record<string, unknown>) => { logged.push([message, fields]); }) as typeof logger.error;
    try { await assert.rejects(cleanupExpired(), /1 unreadable/); } finally { logger.error = write; }
    assert.deepEqual(logged.map(([message]) => message), ["cleanup.row_unreadable", "cleanup.failed"]);
    assert.equal(logged[0]![1].table, "event_outbox"); assert.equal(logged[0]![1].id, broken); assert.ok(logged[0]![1].error instanceof Error);
    assert.ok(!logged.some(([, fields]) => `${(fields.error as Error).stack} ${JSON.stringify(fields.error)}`.includes(text)), "no text in the log");
    now = await rows();
    assert.ok(now.get(broken)!.includes(text)); assert.ok(!now.has(later[0]!) && !now.has(later[1]!));
    for (const id of later.slice(2)) assert.ok(!now.get(id)!.includes(text));

    // One step that fails: the later steps still run and the run fails.
    const [last] = [await eventRow(old, "completed")];
    await db.$client.query("alter table calendar_invites rename to invites_away");
    logged.length = 0; logger.error = ((message: string, fields: Record<string, unknown>) => { logged.push([message, fields]); }) as typeof logger.error;
    try { await assert.rejects(cleanupExpired(), /1 steps/); } finally { logger.error = write; await db.$client.query("alter table invites_away rename to calendar_invites"); }
    assert.deepEqual(logged.map(([message, fields]) => [message, fields.step]), [["cleanup.step_failed", "deleteExpiredInvites"], ["cleanup.row_unreadable", undefined], ["cleanup.failed", undefined]]);
    assert.ok(!(await rows()).has(last!));

    // A stop ends the run after the batch at hand, without a failure; the next run does the rest.
    const [seed] = await db.select().from(events).limit(1);
    const many = Array.from({ length: 150 }, () => ({ ...seed!, id: randomUUID(), deletedAt: null }));
    await db.insert(events).values(many);
    await db.insert(eventOutbox).values(many.map(event => ({ ...target(), eventID: event.id, revision: 1, action: "delete" as const, externalEventID: "native", status: "completed" as const, payload: { event: { ...event, calendars: [home.id] } } as never, createdAt: old, updatedAt: old })));
    await db.delete(eventOutbox).where(eq(eventOutbox.id, broken));
    const waiting = await taskRow(old, "completed"), held = await taskRow(old, "blocked"), before = (await rows()).size;
    const stop = new AbortController(), transaction = db.transaction;
    logged.length = 0; logger.error = ((message: string, fields: Record<string, unknown>) => { logged.push([message, fields]); }) as typeof logger.error;
    db.transaction = (async (...args: Parameters<typeof transaction>) => { const result = await transaction.apply(db, args); if ((await rows()).size < before) stop.abort(); return result; }) as typeof transaction;
    try { await cleanupExpired(stop.signal); } finally { db.transaction = transaction; logger.error = write; }
    now = await rows();
    assert.equal(now.size, before - 100, "one batch"); assert.ok(now.has(waiting) && now.get(held)!.includes(text)); assert.deepEqual(logged, []);
    await cleanupExpired(); now = await rows();
    assert.equal(now.size, before - 151); assert.ok(!now.has(waiting) && !now.get(held)!.includes(text));
  } finally {
    await closeDb?.();
    try { if (created) await dropIdleDatabase((query, values) => admin.query(query, values), databaseName); } finally { await admin.end(); }
  }
  console.log("Cleanup: finished rows, text of deleted items, an unreadable row, a failed step and a stop: OK");
}

main().catch(error => { console.error(error); process.exitCode = 1; });
