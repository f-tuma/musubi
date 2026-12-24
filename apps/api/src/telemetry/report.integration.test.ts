// What leaves the process, read from the request itself, on a database of its
// own: with private text in every column of every table nothing but the closed
// lists goes out, and a server with one person looks like one with nine.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Client, Pool } from "pg";
import { dropOwnedTestDatabase } from "../sync/owned_database_fixture_cleanup";

const HOUR = 3600_000, DAY = 24 * HOUR;
const SECRETS = ["Ann Example", "ann@example.test", "calendar.example.com", "192.0.2.77", "Dentist at noon"];
const PRIVATE = SECRETS.join(" ");

const bodies: string[] = [];
const receiver = createServer((request, response) => {
  let body = "";
  request.on("data", chunk => { body += chunk; });
  request.on("end", () => { bodies.push(body); response.writeHead(204).end(); });
});

/** One row in every table, private text in every column that can hold text. */
async function fillEveryTable(client: Client) {
  const { rows: columns } = await client.query<{ table: string; column: string; type: string; category: string; labels: string[] | null; length: number | null }>(`
    select c.relname as "table", a.attname as "column", format_type(a.atttypid, null) as type, t.typcategory as category,
      information_schema._pg_char_max_length(a.atttypid, a.atttypmod) as length,
      (select array_agg(enumlabel::text order by enumsortorder) from pg_enum where enumtypid = t.oid) as labels
    from pg_class c join pg_attribute a on a.attrelid = c.oid join pg_type t on t.oid = a.atttypid
    where c.relkind = 'r' and c.relnamespace = 'public'::regnamespace and a.attnum > 0 and not a.attisdropped and a.attgenerated = '' and a.attidentity = ''`);
  const tables = new Map<string, typeof columns>();
  for (const column of columns) tables.set(column.table, [...tables.get(column.table) ?? [], column]);
  assert.ok(tables.size > 30, "the search finds the tables");
  // Foreign keys, triggers and checks would refuse rows that are only there to be private.
  await client.query("set session_replication_role = replica");
  const { rows: checks } = await client.query<{ table: string; name: string }>(
    `select conrelid::regclass::text as "table", conname as name from pg_constraint where contype = 'c' and connamespace = 'public'::regnamespace`);
  for (const check of checks) await client.query(`alter table ${check.table} drop constraint "${check.name}"`);
  let texts = 0;
  for (const [table, list] of tables) {
    const values = list.map(({ type, category, labels, length }) => {
      if (labels) return labels[0];
      if (type === "uuid") return randomUUID();
      if (type === "json" || type === "jsonb") return JSON.stringify({ [PRIVATE]: PRIVATE });
      if (category === "A") return type === "text[]" ? [PRIVATE] : [];
      if (category === "S") { texts++; return length ? PRIVATE.slice(0, length) : `${PRIVATE} ${texts}`; }
      if (category === "N") return 7;
      if (category === "B") return false;
      if (category === "D") return type === "date" ? "2026-12-24" : type.startsWith("time ") ? "12:34:56" : "2026-12-24T12:34:56Z";
      if (type === "bytea") return Buffer.from(PRIVATE);
      throw new Error(`${table}: no value for the type ${type}`);
    });
    await client.query(`insert into "${table}" (${list.map(({ column }) => `"${column}"`).join()}) values (${values.map((_, index) => `$${index + 1}`).join()})`, values);
  }
  assert.ok(texts > 100, "the rows hold private text");
  await client.query("set session_replication_role = origin");
}

async function main() {
  assert.equal(process.env.ENVIRONMENT, "test", "Run only against a test database");
  const admin = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  const name = `telemetry_${randomUUID().replace(/-/g, "")}`;
  await admin.query(`create database ${name}`);
  const url = new URL(process.env.DATABASE_URL!);
  url.pathname = `/${name}`;
  process.env.DATABASE_URL = url.href;
  await new Promise<void>(resolve => receiver.listen(0, "127.0.0.1", resolve));

  const { migrateDatabase } = await import("@musubi/db/migrate");
  await migrateDatabase();
  const { startTelemetry } = await import("./send");
  const { ARCHITECTURES, ERROR_CODES, ERROR_RANGES, FEATURES, PROVIDERS, SIZE_RANGES } = await import("./report");
  const { logger } = await import("@musubi/config");
  const { PRODUCT_VERSION } = await import("@musubi/types");
  const { db } = await import("@musubi/db");
  const client = new Client({ connectionString: url.href });
  await client.connect();

  let now = Date.parse("2026-12-24T12:00:00Z");
  let timers: { at: number; run: () => Promise<void> }[] = [];
  const start = (on = true) => startTelemetry({ setting: { on }, environment: "prod", published: true, now: () => now, uptime: () => now, random: () => 0,
    url: `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/v1/report`, after: (delay, run) => { timers.push({ at: now + delay, run }); } });
  const wake = async () => {
    const timer = timers.shift()!;
    now = timer.at;
    await timer.run();
  };
  const next = async () => {
    const sent = bodies.length;
    // It wakes every hour, so a day and a half has at most 37 wakes.
    for (let wakes = 0; bodies.length === sent; wakes++) {
      assert.ok(wakes < 37, "a report goes out");
      await wake();
    }
    assert.equal(bodies.length, sent + 1);
    return JSON.parse(bodies[bodies.length - 1]!);
  };
  const lastReport = async () => (await client.query("select value::text from dispatch_cursors where name = 'telemetry-last-report'")).rows[0].value as string;
  const cursors = async () => (await client.query("select name from dispatch_cursors where name like 'telemetry-%' order by name")).rows;

  /** Checked against the lists word by word, not with the code that is tested. */
  const words = new Set<string>([...ARCHITECTURES, ...PROVIDERS, ...FEATURES, ...ERROR_CODES, ...Object.keys(ERROR_RANGES), ...Object.values(SIZE_RANGES).flatMap(list => Object.keys(list)), PRODUCT_VERSION]);
  const onlyListed = (report: Record<string, unknown>) => {
    assert.deepEqual(Object.keys(report).sort(), ["arch", "calendars", "errors", "events", "features", "format", "id", "people", "providers", "version"]);
    const { id, format, errors, ...rest } = report as { id: string; format: number; errors: Record<string, string> };
    assert.match(id, /^[0-9a-f]{32}$/);
    assert.equal(format, 1);
    for (const word of [...Object.values(rest).flat(), ...Object.entries(errors).flat()]) assert.ok(words.has(word as string), `${word} is on no list`);
  };
  const write = process.stderr.write;
  try {
    // Off stores nothing.
    await start(false);
    assert.deepEqual([await cursors(), timers.length, bodies.length], [[], 0, 0]);

    // --- Private text everywhere ----------------------------------------------
    await fillEveryTable(client);
    await start();
    const firstStart = now;
    process.stderr.write = () => true;
    for (const secret of SECRETS) {
      logger.error(secret, { error: new Error(secret) });
      logger.error("sync.push.failed", { error: new Error(secret), account: secret });
      logger.error("sync.work.failed", { reason: secret });
    }
    process.stderr.write = write;
    const everything = await next();
    assert.equal(now, firstStart + DAY, "not before 24 hours after the first start");
    onlyListed(everything);
    for (const secret of [...SECRETS, ...SECRETS.flatMap(text => text.split(/[ @]/)).filter(text => text.length > 3)]) assert.ok(!bodies[0]!.includes(secret), secret);
    assert.deepEqual(everything.errors, { other: "10-99", "sync.push.failed": "1-9" });
    assert.ok(everything.features.length > 4, "the rows were read");

    // A restart on the same day sends nothing more that day.
    timers = [];
    await start();
    assert.equal((await cursors()).length, 2);

    // --- Small servers ----------------------------------------------------------
    const { rows: tables } = await client.query<{ name: string }>(`select quote_ident(relname) as name from pg_class where relkind = 'r' and relnamespace = 'public'::regnamespace and relname <> 'dispatch_cursors'`);
    await client.query(`truncate ${tables.map(table => table.name).join()} cascade`);
    const nobody = await next();
    assert.equal(new Date(now).toISOString(), "2026-12-26T00:00:00.000Z");
    const grow = async (from: number, to: number, calendars: number, events: number) => {
      await client.query(`insert into "user" (id, name, email, email_verified) select 'p' || n, 'P', 'p' || n || '@example.test', true from generate_series($1::int, $2::int) n`, [from, to]);
      await client.query(`insert into calendars (id, creator_id, name, color) select gen_random_uuid(), 'p' || n, 'C', '#123456' from generate_series($1::int, $2::int) n, generate_series(1, $3::int)`, [from, to, calendars]);
      await client.query(`insert into events (id, creator_id, name, color, organizer, start_at, end_at) select gen_random_uuid(), 'p' || n, 'E', '#123456', 'O', now(), now() from generate_series($1::int, $2::int) n, generate_series(1, $3::int)`, [from, to, events]);
    };
    await grow(1, 1, 1, 1);
    const one = await next();
    await grow(2, 9, 5, 100);
    const nine = await next();
    const withoutId = ({ id: _id, ...rest }: Record<string, unknown>) => rest;
    assert.deepEqual(withoutId(one), withoutId(nobody));
    assert.deepEqual(withoutId(nine), withoutId(one), "one person and nine people cannot be told apart");
    assert.equal(new Set([nobody, one, nine, everything].map(report => report.id)).size, 4, "no two days share an id");
    await grow(10, 10, 20, 200);
    const ten = await next();
    assert.deepEqual([ten.people, ten.calendars, ten.events], ["10-49", "50-199", "1000-9999"]);

    // --- A database that fails: nothing is sent, and the next day is planned ------
    await client.query(`alter table calendars rename to calendars_away`);
    const sent = bodies.length, before = await lastReport();
    for (let wakes = 0; await lastReport() === before; wakes++) {
      assert.ok(wakes < 37, "the day was tried");
      await wake();
    }
    assert.deepEqual([bodies.length, timers.length], [sent, 1]);
    await client.query(`alter table calendars_away rename to calendars`);

    // --- Moments that a wrong clock stored -----------------------------------------
    await client.query(`update dispatch_cursors set value = $1 where name like 'telemetry-%'`, [new Date(now + 400 * DAY)]);
    timers = [];
    const restarted = now;
    await start();
    await next();
    assert.equal(now, restarted + DAY, "counts as now and is not waited for");
    assert.equal((await client.query(`select 1 from dispatch_cursors where name like 'telemetry-%' and value <= $1`, [new Date(now)])).rowCount, 2, "and is replaced");
  } finally {
    process.stderr.write = write;
    receiver.closeAllConnections();
    await new Promise(resolve => receiver.close(resolve));
    await client.end();
    await db.$client.end();
    // An ended pool may still have connections that are closing.
    await dropOwnedTestDatabase(admin, name, "telemetry_", { timeoutMs: 10_000 });
    await admin.end();
  }
  console.log("telemetry report on a real database: PASS");
}

void main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
