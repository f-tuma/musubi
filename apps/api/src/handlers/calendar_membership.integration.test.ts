import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { CalendarSchema, type Calendar } from "@musubi/types";
import { dropIdleDatabase } from "../../../sync-reference/conformance/sessions.mjs";
import { migrateUpTo } from "../../../../packages/db/src/queries/migration.fixture";

// The two choices a member makes for themselves alone, on a database that was
// filled before their columns existed: shape and "takes my time".

type Answer = { body: any; status: number };
type Handler = (req: never, res: never) => Promise<unknown>;

async function call(handler: Handler, userID: string, req: { body?: unknown; params?: Record<string, string> } = {}): Promise<Answer> {
  const answer: Answer = { body: undefined, status: 0 };
  const res = {
    json(value: unknown) { answer.body = JSON.parse(JSON.stringify(value)); return res; },
    status(code: number) { answer.status = code; return res; },
  };
  await handler({ params: {}, ...req, user: { id: userID, name: userID, email: `${userID}@example.test` } } as never, res as never);
  return answer;
}

/** The messages one device of the person receives. */
async function listen(userID: string) {
  const { createStreamHandler } = await import("./stream");
  const messages: { type: string; payload: Record<string, unknown> }[] = [];
  const req = Object.assign(new EventEmitter(), { user: { id: userID, isExternal: true } });
  const res = Object.assign(new EventEmitter(), {
    end() {}, flushHeaders() {}, setHeader() {},
    write(frame: string) {
      const data = /^data: (.*)$/m.exec(frame);
      if (data) messages.push(JSON.parse(data[1]!));
    },
  });
  await createStreamHandler(async () => true)(req as never, res as never);
  return { messages, close: () => res.emit("close") };
}

async function fill(pool: pg.Pool) {
  const ids = {
    ada: randomUUID(), bo: randomUUID(), guest: randomUUID(), stranger: randomUUID(),
    home: randomUUID(), own: randomUUID(), lent: randomUUID(), holidays: randomUUID(),
  };
  for (const id of [ids.ada, ids.bo, ids.guest, ids.stranger]) {
    await pool.query('insert into "user"(id,name,email,is_external) values ($1,$1,$2,$3)',
      [id, `${id}@${id === ids.guest ? "federated.invalid" : "example.test"}`, id === ids.guest]);
  }
  const calendars = [
    { id: ids.home, color: "#FE967D", role: "owner" },
    { id: ids.own, color: "#88BDFE", role: "owner", provider: "owner" },
    // Google lets Ada write here, but the calendar is another person's.
    { id: ids.lent, color: "#1BADF8", role: "owner", provider: "writer" },
    { id: ids.holidays, color: "#0B8043", role: "viewer", provider: "reader" },
  ];
  for (const [index, { id, color, role, provider }] of calendars.entries()) {
    await pool.query("insert into calendars(id,creator_id,name,color) values ($1,$2,'Fixture',$3)", [id, ids.ada, color]);
    await pool.query("insert into calendar_members(user_id,calendar_id,role,created_at) values ($1,$2,$3,$4)",
      [ids.ada, id, role, new Date(Date.UTC(2026, 0, index + 1))]);
    if (provider) {
      await pool.query(`insert into external_calendars(provider,user_id,account_id,calendar_id,external_calendar_id,provider_access_role)
        values ('google',$1,'account',$2,$3,$3)`, [ids.ada, id, provider]);
    }
  }
  for (const [member, role] of [[ids.bo, "viewer"], [ids.guest, "editor"]]) {
    await pool.query("insert into calendar_members(user_id,calendar_id,role) values ($1,$2,$3)", [member, ids.home, role]);
  }
  return ids;
}

async function check(ids: Awaited<ReturnType<typeof fill>>) {
  const { db, removeCalendar, deleteUserWithCalendarRevisions } = await import("@musubi/db");
  const { handlerGetCalendars, handlerPatchOwnMembership, handlerUpdateCalendar } = await import("./calendars");
  const list = async (userID: string): Promise<Record<string, Calendar>> => {
    const { body } = await call(handlerGetCalendars, userID);
    return Object.fromEntries(CalendarSchema.array().parse(body).map((calendar) => [calendar.id, calendar]));
  };
  const mine = async (userID: string) => Object.fromEntries(Object.entries(await list(userID))
    .map(([id, { shape, takesMyTime }]) => [id, [shape, takesMyTime]]));

  // Members from before the columns: shapes in the order of joining, and only
  // Ada's own calendars take her time.
  const [first, second] = await Promise.all([mine(ids.ada), mine(ids.ada)]);
  assert.deepEqual(first, {
    [ids.home]: ["circle", true], [ids.own]: ["flower", true],
    [ids.lent]: ["sun", false], [ids.holidays]: ["triangle", false],
  });
  assert.deepEqual(second, first, "Two devices that read first at once agree");
  assert.deepEqual(await mine(ids.bo), { [ids.home]: ["circle", false] }, "Sharing a calendar does not pass on that it takes time");
  assert.deepEqual(await mine(ids.guest), { [ids.home]: [null, false] }, "A guest's own client gives out the shape");

  // A viewer sets their own, and only their devices hear of it.
  const [ada, bo] = [await listen(ids.ada), await listen(ids.bo)];
  const patch = (userID: string, body: unknown, calendarId = ids.home) =>
    call(handlerPatchOwnMembership, userID, { body, params: { calendarId } });
  assert.deepEqual(await patch(ids.bo, { shape: "diamond" }),
    { status: 200, body: { id: ids.home, shape: "diamond", takesMyTime: false } });
  assert.deepEqual((await patch(ids.bo, { takesMyTime: true })).body, { id: ids.home, shape: "diamond", takesMyTime: true });
  assert.deepEqual(ada.messages, []);
  assert.deepEqual(bo.messages.map(({ type, payload }) => [type, payload.shape, payload.takesMyTime, payload.role, payload.color]), [
    ["calendar_updated", "diamond", false, "viewer", "#FE967D"],
    ["calendar_updated", "diamond", true, "viewer", "#FE967D"],
  ]);
  assert.deepEqual(await mine(ids.ada), first, "The other member keeps theirs");
  assert.equal((await patch(ids.guest, { shape: "sun" })).body.shape, "sun", "A member from another server chooses here too");

  // The owner's edit of the shared calendar neither carries nor changes them.
  const home = (await list(ids.ada))[ids.home]!;
  bo.messages.length = 0;
  await call(handlerUpdateCalendar, ids.ada, { body: { ...home, color: "#FFD249", shape: "square", takesMyTime: false } });
  assert.equal(bo.messages.length, 1);
  assert.equal("shape" in bo.messages[0]!.payload || "takesMyTime" in bo.messages[0]!.payload, false);
  // A phone from before the fields sends the calendar without them.
  const { shape: _shape, takesMyTime: _takesMyTime, ...old } = home;
  await call(handlerUpdateCalendar, ids.ada, { body: old });
  assert.deepEqual((await mine(ids.ada))[ids.home], ["circle", true]);
  assert.deepEqual((await mine(ids.bo))[ids.home], ["diamond", true]);
  ada.close();
  bo.close();

  for (const [userID, body, kind] of [
    [ids.stranger, { shape: "sun" }, "Forbidden"], [ids.bo, {}, "BadRequest"], [ids.bo, { shape: "star" }, "BadRequest"],
  ] as const) await assert.rejects(patch(userID, body), { kind });

  // Shapes stay when a calendar goes, and the free one is given out next.
  await removeCalendar(ids.own);
  assert.deepEqual((await mine(ids.ada))[ids.lent], ["sun", false]);
  await deleteUserWithCalendarRevisions(ids.bo);
  const left = await db.$client.query("select 1 from calendar_members where user_id = $1", [ids.bo]);
  assert.equal(left.rowCount, 0, "Deleting the account deletes the choices");
}

async function main() {
  assert.equal(process.env.ENVIRONMENT, "test", "Use only a disposable PostgreSQL database.");
  const url = new URL(process.env.DATABASE_URL!);
  const name = `musubi_membership_${randomUUID().replace(/-/g, "")}`;
  const admin = new pg.Client({ connectionString: url.toString() });
  await admin.connect();
  await admin.query(`CREATE DATABASE "${name}"`);
  try {
    url.pathname = `/${name}`;
    process.env.DATABASE_URL = url.toString();
    const pool = new pg.Pool({ connectionString: url.toString() });
    try {
      await migrateUpTo(pool, "0093_purge_finished_deliveries");
      const ids = await fill(pool);
      await migrate(drizzle(pool), { migrationsFolder: fileURLToPath(new URL("../../../../packages/db/drizzle", import.meta.url)) });
      const { db } = await import("@musubi/db");
      try { await check(ids); } finally { await db.$client.end(); }
    } finally { await pool.end(); }
  } finally {
    await dropIdleDatabase((text: string, values: unknown[]) => admin.query(text, values), name);
    await admin.end();
  }
  console.log("Calendar shape and takes-my-time per member, upgraded database: OK");
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
