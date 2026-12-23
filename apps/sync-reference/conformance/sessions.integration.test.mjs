import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { dropIdleDatabase } from "./sessions.mjs";

// pg-pool resolves end() before PostgreSQL has seen its sockets close. Count
// how often one look still lists a session, and prove that every plain DROP
// still succeeds after waiting for none. SESSIONS_REPEATS sets the repeats.
assert.equal(process.env.ENVIRONMENT, "test", "An explicit disposable PostgreSQL is required");
const adminUrl = process.env.REFERENCE_DATABASE_URL ?? (process.env.ENVIRONMENT === "test" ? process.env.DATABASE_URL : undefined);
assert.ok(adminUrl, "An explicit disposable PostgreSQL is required");
const admin = new Pool({ connectionString: adminUrl, max: 1 });
const repeats = Number(process.env.SESSIONS_REPEATS ?? 5);
assert.ok(Number.isSafeInteger(repeats) && repeats > 0 && repeats <= 1000);
let singleLookSawSessions = 0, drops = 0;
try {
  for (let index = 0; index < repeats; index++) {
    const name = `sessions_drain_${randomUUID().replaceAll("-", "")}`;
    await admin.query(`CREATE DATABASE "${name}"`);
    const url = new URL(adminUrl); url.pathname = `/${name}`;
    const pools = Array.from({ length: 3 }, () => new Pool({ connectionString: url.href, max: 5 }));
    await Promise.all(pools.flatMap(pool => Array.from({ length: 10 }, () => pool.query("SELECT pg_sleep(0.005)"))));
    await Promise.all(pools.map(pool => pool.end()));
    if ((await admin.query("SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname=$1", [name])).rows[0].count !== 0) singleLookSawSessions++;
    await dropIdleDatabase((text, values) => admin.query(text, values), name); drops++;
    assert.equal((await admin.query("SELECT 1 FROM pg_database WHERE datname=$1", [name])).rowCount, 0);
  }
} finally { await admin.end(); }
console.log(JSON.stringify({ repeats, drops, singleLookSawSessions }));
