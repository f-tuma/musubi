import { setTimeout as pause } from "node:timers/promises";

/** pg-pool resolves end() a few milliseconds before PostgreSQL has seen its
 * sockets close, so one look at pg_stat_activity can still list them. Look
 * again until the databases list no session or the deadline passes, and
 * return the sessions left: the caller refuses to drop when any remain. No
 * session is ever terminated. `query` is a pg query function. */
export async function remainingSessions(query, names, { timeoutMs = 5000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const { rows } = await query("SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname=ANY($1::text[])", [names]);
    if (rows[0].count === 0 || Date.now() >= deadline) return rows[0].count;
    await pause(20);
  }
}

/** A plain DROP of a test-owned database once it lists no session; refuses,
 * and never forces, while any session remains after the deadline. */
export async function dropIdleDatabase(query, name, options) {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(name)) throw new Error("Refusing an unexpected test database name");
  const left = await remainingSessions(query, [name], options);
  if (left !== 0) throw new Error(`Refusing to drop ${name} while ${left} session(s) remain`);
  await query(`DROP DATABASE "${name}"`, []);
}
