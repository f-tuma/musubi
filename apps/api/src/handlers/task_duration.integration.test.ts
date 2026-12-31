import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { ForbiddenError, TaskSchema } from "@musubi/types";
import { dropIdleDatabase } from "../../../sync-reference/conformance/sessions.mjs";
import { migrateUpTo } from "../../../../packages/db/src/queries/migration.fixture";
import { listen } from "./handler.fixture";

// How long a task should take: an edit like any other in Musubi, which no
// calendar receives and no sync takes away.

const LIST = "musubi-google-task-list:list";

async function fill(pool: pg.Pool) {
  const ids = { ada: `ada-${randomUUID()}`, bo: `bo-${randomUUID()}`, calendar: randomUUID(), account: randomUUID(), link: randomUUID(), task: randomUUID() };
  for (const id of [ids.ada, ids.bo]) await pool.query('insert into "user"(id,name,email) values ($1,$1,$2)', [id, `${id}@example.test`]);
  await pool.query("insert into calendars(id,creator_id,name,color) values ($1,$2,'Fixture','#FE967D')", [ids.calendar, ids.ada]);
  await pool.query("insert into calendar_members(user_id,calendar_id,role) values ($1,$3,'owner'),($2,$3,'viewer')", [ids.ada, ids.bo, ids.calendar]);
  await pool.query(`insert into external_calendars(id,provider,user_id,account_id,calendar_id,external_calendar_id,supports_events,supports_tasks)
    values ($1,'google',$2,$3,$4,$5,false,true)`, [ids.link, ids.ada, ids.account, ids.calendar, LIST]);
  await pool.query("insert into tasks(id,creator_id,calendar_id,origin_calendar_id,title) values ($1,$2,$3,$3,'Old task')", [ids.task, ids.ada, ids.calendar]);
  await pool.query("insert into calendar_tasks(task_id,calendar_id) values ($1,$2)", [ids.task, ids.calendar]);
  await pool.query(`insert into external_tasks(provider,task_id,calendar_id,external_calendar_id,external_task_id,etag,external_calendar_link_id,account_id,projection_baseline)
    values ('google',$1,$2,$3,'native','"1"',$4,$5,'{"title":"Old task","notes":null,"status":"needsAction","due":null}')`,
  [ids.task, ids.calendar, LIST, ids.link, ids.account]);
  return ids;
}

async function check(ids: Awaited<ReturnType<typeof fill>>) {
  const { db, taskOutbox, upsertExternalTask } = await import("@musubi/db");
  const { handlerCreateTask, handlerForkTask, handlerGetTask, handlerUpdateTask } = await import("./tasks");
  const send = async (handler: (req: never, res: never) => Promise<unknown>, userID: string, method: string, taskId: string, body?: unknown) => {
    const answer = { body: undefined as any, status: 200 };
    const res = { json(value: unknown) { answer.body = JSON.parse(JSON.stringify(value)); return res; }, status(code: number) { answer.status = code; return res; } };
    await handler({ body, get: () => undefined, method, params: { taskId }, user: { id: userID } } as never, res as never);
    return answer;
  };
  const read = async (userID = ids.ada, id = ids.task) => TaskSchema.parse((await send(handlerGetTask, userID, "GET", id)).body);
  const patch = async (patch: unknown, userID = ids.ada) =>
    send(handlerUpdateTask, userID, "PATCH", ids.task, { expectedRevision: (await read()).revision, patch });
  const sent = async () => (await db.select().from(taskOutbox).where(eq(taskOutbox.taskID, ids.task))).length;

  // A task from before the column has no length, and says so.
  assert.equal((await read()).estimatedDuration, null);

  // The length alone goes to no calendar and is no new version for one.
  const device = await listen(ids.bo);
  const before = await read();
  const { status, body } = await patch({ estimatedDuration: "PT90M" });
  assert.equal(status, 200);
  assert.deepEqual([body.task.estimatedDuration, body.task.revision, body.task.sequence], ["PT1H30M", before.revision! + 1, before.sequence]);
  assert.equal(await sent(), 0);
  assert.equal((await read(ids.bo)).estimatedDuration, "PT1H30M", "everyone who reads the task reads its length");
  await assert.rejects(patch({ estimatedDuration: "PT5M" }, ids.bo), ForbiddenError);

  // A stale edit is refused like any other, with the task as it is now.
  const stale = await send(handlerUpdateTask, ids.ada, "PATCH", ids.task, { expectedRevision: before.revision, patch: { estimatedDuration: null } });
  assert.deepEqual([stale.status, stale.body.current.estimatedDuration], [409, "PT1H30M"]);

  // The calendar's own change, read by a sync, leaves the length.
  const values = { title: "Renamed there", description: null, status: "needs-action" as const, start: null, due: null, isAllDay: false, completedAt: null,
    percentComplete: 0, priority: 0, recurrence: null, relatedTo: null, sequence: 0, url: null };
  assert.equal(await upsertExternalTask("google", ids.ada, ids.calendar, LIST, "native", values, '"2"', null, undefined,
    { sourceID: ids.link, accountID: ids.account, providerAccessRevision: 0 }, { title: "Renamed there", notes: null, status: "needsAction", due: null }), true);
  assert.deepEqual([(await read()).title, (await read()).estimatedDuration], ["Renamed there", "PT1H30M"]);

  // With the start it is one edit, and the calendar gets that edit.
  const planned = await patch({ start: "2026-10-01T08:00:00Z", isAllDay: false, estimatedDuration: "PT45M" });
  assert.deepEqual([planned.body.task.start, planned.body.task.estimatedDuration], ["2026-10-01T08:00:00.000Z", "PT45M"]);
  assert.equal(await sent(), 1);

  // An older client sends the whole task without the length.
  const { estimatedDuration: _unknown, ...old } = await read();
  const put = await send(handlerUpdateTask, ids.ada, "PUT", ids.task, { ...old, title: "From an old phone", expectedRevision: old.revision });
  assert.deepEqual([put.status, put.body.task.title, put.body.task.estimatedDuration], [200, "From an old phone", "PT45M"]);

  const created = await send(handlerCreateTask, ids.ada, "POST", "", { id: randomUUID(), calendarID: ids.calendar, title: "New", estimatedDuration: "PT2H" });
  assert.deepEqual([created.status, created.body.task.estimatedDuration], [201, "PT2H"]);
  const copy = await send(handlerForkTask, ids.ada, "POST", ids.task, { calendarID: ids.calendar, expectedRevision: (await read()).revision });
  assert.deepEqual([copy.status, copy.body.task.estimatedDuration], [201, "PT45M"]);
  assert.equal((await patch({ estimatedDuration: null })).body.task.estimatedDuration, null);
  assert.ok(device.messages.some(({ type, payload }) => type === "task_updated" && payload.id === ids.task), "other people's devices are told");
  device.close();
}

async function main() {
  assert.equal(process.env.ENVIRONMENT, "test", "Use only a disposable PostgreSQL database.");
  const url = new URL(process.env.DATABASE_URL!);
  const name = `musubi_task_duration_${randomUUID().replace(/-/g, "")}`;
  const admin = new pg.Client({ connectionString: url.toString() });
  await admin.connect();
  await admin.query(`CREATE DATABASE "${name}"`);
  try {
    url.pathname = `/${name}`;
    process.env.DATABASE_URL = url.toString();
    const pool = new pg.Pool({ connectionString: url.toString() });
    try {
      await migrateUpTo(pool, "0096_settings_hidden_parts");
      const ids = await fill(pool);
      await migrate(drizzle(pool), { migrationsFolder: fileURLToPath(new URL("../../../../packages/db/drizzle", import.meta.url)) });
      const { db } = await import("@musubi/db");
      try { await check(ids); } finally { await db.$client.end(); }
    } finally { await pool.end(); }
  } finally {
    await dropIdleDatabase((text: string, values: unknown[]) => admin.query(text, values), name);
    await admin.end();
  }
  console.log("A task's estimated duration, upgraded database: OK");
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
