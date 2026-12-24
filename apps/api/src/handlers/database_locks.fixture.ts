import assert from "node:assert/strict";
import { Pool } from "pg";

const LOCK_DEADLINE_MS = 10_000;

/** Puts concurrent requests in order by the database's own locks, so every run meets the same moment. */
export function databaseLocks() {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 4 });

  /** Holds a lock while `run` puts requests in line behind it. */
  async function holding<T>(sql: string, values: string[], run: () => Promise<T>) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(sql, values);
      return await run();
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  }
  /** Resolves once this many statements wait for a lock in this database. */
  async function waiting(count: number) {
    const deadline = Date.now() + LOCK_DEADLINE_MS;
    for (;;) {
      const { rows } = await pool.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'");
      if (rows[0].n >= count) return;
      assert.ok(Date.now() < deadline, `only ${rows[0].n} of ${count} requests wait for a lock`);
    }
  }
  /** Makes one statement of this account's fail, as a lost connection would. */
  async function failing(table: string, condition: string, run: () => Promise<void>, statement: "INSERT OR UPDATE" | "DELETE" = "INSERT OR UPDATE") {
    await pool.query(`CREATE FUNCTION injected_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected failure'; END $$`);
    try {
      await pool.query(`CREATE TRIGGER injected_failure BEFORE ${statement} ON "${table}" FOR EACH ROW WHEN (${condition}) EXECUTE FUNCTION injected_failure()`);
      await run();
    } finally {
      await pool.query("DROP FUNCTION injected_failure() CASCADE");
    }
  }
  return { holding, waiting, failing, close: () => pool.end() };
}
