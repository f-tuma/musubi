// A migration that meets an open transaction: other readers wait no longer than
// the limit, the start fails with a line that names the transaction, nothing of
// the migration stays, and a later start finishes it. The migrator runs in its
// own process, as in a container; the database is created for this test.
//
// Run: ENVIRONMENT=test DATABASE_URL=... tsx src/queries/migration-lock.integration.test.ts
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";
import { dropIdleDatabase } from "../../../../apps/sync-reference/conformance/sessions.mjs";
import { migrateUpTo } from "./migration.fixture";

/** What a busy machine may add to a wait. Less than a second full limit would. */
const SLOW_MACHINE_MS = 1_800;
const READ = 'select count(*) from "user"';

async function scenes(url: string, pool: pg.Pool, limitMs: number) {
  const clients: pg.Client[] = [];
  const migrators: Promise<unknown>[] = [];
  const open = async (application: string, statement: string) => {
    const client = new pg.Client({ connectionString: url, application_name: application });
    clients.push(client);
    await client.connect();
    await client.query("begin");
    const { rows: [{ pid }] } = await client.query<{ pid: number }>("select pg_backend_pid() as pid");
    await client.query(statement);
    return { pid, end: () => client.query("rollback") };
  };
  const start = () => {
    const migrator = spawn(process.execPath, ["--import", createRequire(import.meta.url).resolve("tsx"), fileURLToPath(new URL("../migrate.ts", import.meta.url))],
      { env: { ...process.env, DATABASE_URL: url }, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    for (const stream of [migrator.stdout, migrator.stderr]) stream.setEncoding("utf8").on("data", (text: string) => { output += text; });
    const ended = once(migrator, "close").then(([code]) => ({ code, output }));
    migrators.push(ended);
    return ended;
  };
  const waiting = async () => {
    const giveUp = performance.now() + 30_000;
    for (;;) {
      const { rowCount } = await pool.query("select 1 from pg_stat_activity where datname = current_database() and application_name = 'musubi-migrate' and wait_event_type = 'Lock'");
      if (rowCount) return;
      assert.ok(performance.now() < giveUp, "the migration never waited for a lock");
      await sleep(20);
    }
  };
  /** How long somebody waits who only wants to read. */
  const timedRead = async () => {
    const began = performance.now();
    await pool.query(READ);
    return performance.now() - began;
  };
  const state = async () => ({
    applied: (await pool.query("select count(*)::int as n from drizzle.__drizzle_migrations")).rows[0].n,
    columns: (await pool.query(`select table_name, column_name from information_schema.columns where (table_name, column_name) in (('user', 'contact_email'), ('calendar_invites', 'created_by'))`)).rowCount,
  });
  const blocked = ({ code, output }: { code: number; output: string }) => {
    assert.equal(code, 1, output);
    const line = output.split("\n").find((text) => text.includes("database.migration.blocked"));
    assert.ok(line, output);
    assert.doesNotMatch(output, /select count|alter table|insert into|update "/i, "The log quotes a statement");
    return JSON.parse(line) as { level: string; limitMs: number; waitedMs: number; blockers: { pid: number; application: string; state: string; openForSeconds: number }[] };
  };

  try {
    const before = await state();
    assert.equal(before.columns, 0);

    const reader = await open("open-reader", READ);
    const first = start();
    await waiting();
    const waited = await timedRead();
    assert.ok(waited < limitMs + SLOW_MACHINE_MS, `another reader waited ${waited} ms`);
    const line = blocked(await first);
    assert.deepEqual([line.level, line.limitMs], ["error", limitMs]);
    const [{ openForSeconds, ...blocker }, ...others] = line.blockers;
    assert.deepEqual([blocker, others], [{ pid: reader.pid, application: "open-reader", state: "idle in transaction" }, []]);
    assert.ok(openForSeconds >= Math.floor(limitMs / 1000) - 1, `open for ${openForSeconds} s`);
    assert.deepEqual(await state(), before, "Something of the refused migration stayed");

    // The reader ends in time, but the migration then holds "user" and waits for
    // the next table. Both waits together keep to the limit.
    const writer = await open("open-writer", "lock table external_events in row exclusive mode");
    const second = start();
    await waiting();
    const behind = timedRead();
    await sleep(limitMs * 0.6);
    await reader.end();
    const waitedForBoth = await behind;
    assert.ok(waitedForBoth < limitMs + SLOW_MACHINE_MS, `another reader waited ${waitedForBoth} ms for two locks`);
    assert.deepEqual(blocked(await second).blockers.map(({ pid, application }) => ({ pid, application })), [{ pid: writer.pid, application: "open-writer" }]);
    assert.deepEqual(await state(), before, "Something of the refused migration stayed");

    await writer.end();
    const last = await start();
    assert.equal(last.code, 0, last.output);
    const after = await state();
    assert.equal(after.columns, 2);
    assert.ok(after.applied > before.applied);
    console.log(`readers waited ${Math.round(waited)} ms and ${Math.round(waitedForBoth)} ms; limit ${limitMs} ms`);
  } finally {
    for (const client of clients) await client.end();
    // After a failed check one may still run; without the readers it ends by itself.
    await Promise.all(migrators);
  }
}

async function main() {
  assert.equal(process.env.ENVIRONMENT, "test", "Refusing to run outside a test database");
  const url = new URL(process.env.DATABASE_URL!);
  const name = `musubi_migration_lock_${randomUUID().replaceAll("-", "")}`;
  const { MIGRATION_LOCK_LIMIT_MS } = await import("../migrate");
  const admin = new pg.Client({ connectionString: url.toString() });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE "${name}"`);
    url.pathname = `/${name}`;
    // A read that nothing lets through fails instead of hanging.
    const pool = new pg.Pool({ connectionString: url.toString(), statement_timeout: 4 * MIGRATION_LOCK_LIMIT_MS });
    try {
      await migrateUpTo(pool, "0087_project_news");
      await scenes(url.toString(), pool, MIGRATION_LOCK_LIMIT_MS);
    } finally {
      await pool.end();
      await dropIdleDatabase((text, values) => admin.query(text, values), name);
    }
  } finally {
    await admin.end();
  }
  console.log("migration lock integration: OK");
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
