import { setTimeout as sleep } from "node:timers/promises";
import { config, logger } from "@musubi/config";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { Client } from "pg";

// Runtime migrator — applies the generated SQL in ../drizzle at deploy time
// using drizzle-orm's own migrator (drizzle-orm/node-postgres). The image no
// longer ships the drizzle-kit CLI; this reads the same journal table
// (drizzle.__drizzle_migrations) drizzle-kit writes, so existing databases are
// picked up without re-running applied migrations.
const migrationsFolder = resolve(
	dirname(fileURLToPath(import.meta.url)),
	"../drizzle",
);

/**
 * How long all migrations of one start may wait for locks together. While one
 * waits, and while it holds a table and waits for the next, everybody who reads
 * that table waits behind it.
 */
export const MIGRATION_LOCK_LIMIT_MS = 5_000;
const SAMPLE_MS = 100;

/** Who holds a lock the migration needs. Never what they run: a query can carry personal data. */
type Blocker = { pid: number; application: string | null; state: string | null; openForSeconds: number | null };

const connection = async (application: string) => {
	const client = new Client({ connectionString: config.db.databaseUrl, application_name: application });
	// A lost connection fails the next query on it, which is where it is handled.
	client.on("error", () => {});
	await client.connect();
	return client;
};

/**
 * Adds up how long the backend `pid` waits for locks, remembers who held them
 * last, and cancels its statement when the sum reaches the limit.
 */
async function watchLockWaits(pid: number) {
	const client = await connection("musubi-migrate-watch");
	const stopped = new AbortController();
	const seen = { waitedMs: 0, cancelled: false, blockers: [] as Blocker[] };
	const watch = async () => {
		let sampledAt = performance.now();
		while (!stopped.signal.aborted) {
			const { rows } = await client.query<Blocker>(
				`SELECT blocker.pid, coalesce(nullif(activity.application_name, ''), activity.backend_type) AS application,
					activity.state, floor(extract(epoch FROM clock_timestamp() - activity.xact_start))::int AS "openForSeconds"
				FROM (SELECT DISTINCT unnest(pg_blocking_pids($1)) AS pid) blocker
				LEFT JOIN pg_stat_activity activity ON activity.pid = blocker.pid ORDER BY blocker.pid`, [pid]);
			const now = performance.now();
			if (rows.length) {
				seen.waitedMs += now - sampledAt;
				seen.blockers = rows;
				if (seen.waitedMs >= MIGRATION_LOCK_LIMIT_MS) {
					seen.cancelled = true;
					await client.query("SELECT pg_cancel_backend($1)", [pid]);
				}
			}
			sampledAt = now;
			await sleep(SAMPLE_MS, undefined, { signal: stopped.signal }).catch(() => {});
		}
	};
	// Without the watcher each single wait still ends at lock_timeout.
	const watching = watch().catch((error) => logger.warn("database.migration.watch_failed", { error }));
	return async () => {
		stopped.abort();
		await watching;
		await client.end();
		return seen;
	};
}

function postgresCode(error: unknown): unknown {
	if (!(error instanceof Error)) return undefined;
	if ("code" in error) return error.code;
	return "cause" in error ? postgresCode(error.cause) : undefined;
}

/**
 * Applies the pending migrations in one transaction. Gives up when locks keep
 * them waiting longer than the limit: nothing is changed then, the log names
 * who held the locks, and the next start tries again.
 */
export async function migrateDatabase() {
	const client = await connection("musubi-migrate");
	try {
		const { rows: [{ pid }] } = await client.query<{ pid: number }>(
			"SELECT pg_backend_pid() AS pid, set_config('lock_timeout', $1, false)", [`${MIGRATION_LOCK_LIMIT_MS}ms`]);
		const stopWatching = await watchLockWaits(pid);
		let failure: { error: unknown } | undefined;
		try {
			await migrate(drizzle(client), { migrationsFolder });
		} catch (error) {
			failure = { error };
		}
		const { waitedMs, cancelled, blockers } = await stopWatching();
		if (failure) {
			const code = postgresCode(failure.error);
			// lock_not_available, or query_canceled by the watcher.
			if (code !== "55P03" && !(cancelled && code === "57014")) throw failure.error;
			logger.error("database.migration.blocked", { limitMs: MIGRATION_LOCK_LIMIT_MS, waitedMs: Math.round(waitedMs), blockers });
			// Without the cause, which quotes the statement.
			throw new Error("The database migration waited too long for a lock and changed nothing. The next start tries again.");
		}
	} finally {
		await client.end();
	}
	console.log(`migrations applied from ${migrationsFolder}`);
}

if (
	process.argv[1] &&
	resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
	migrateDatabase()
		.then(() => process.exit(0))
		.catch((error) => {
			console.error("migration failed:", error);
			process.exit(1);
		});
}
