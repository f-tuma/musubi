// What the anonymous report says about the database: sizes as ranges, and which
// providers and features are in use.
import { Pool } from "pg";
import { sql, type SQL } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { config } from "@musubi/config";
import { awaitsConversion } from "@musubi/db";
import { canSendEmail } from "@musubi/emails";
import { PROVIDERS, rangeOf, SIZE_RANGES, type TelemetryReport } from "./report";

const STATEMENT_LIMIT_MS = 10_000;

/** Counts no further than the highest range needs, so a large table costs no more than that. */
const size = (from: SQL, ranges: Record<string, number>) =>
  sql`(select count(*)::int from (select 1 from ${from} limit ${Math.max(...Object.values(ranges))}) as counted)`;

const people = sql`"user" where not "user".is_external and not "user".is_anonymous and not (${awaitsConversion()})`;

type StoredFeature = Exclude<TelemetryReport["features"][number], "email">;
const inUse: Record<StoredFeature, SQL> = {
  shared_calendars: sql`calendar_members join calendars on calendars.id = calendar_members.calendar_id where calendar_members.user_id <> calendars.creator_id`,
  tasks: sql`tasks`,
  answers: sql`event_users join events on events.id = event_users.event_id where event_users.user_id <> events.creator_id`,
  event_reminders: sql`event_reminders`,
  browser_notifications: sql`push_subscriptions`,
  pages: sql`pages where not is_default`,
  other_servers: sql`(select 1 from musubi_accounts union all select 1 from "user" where is_external) as connected`,
};
const STORED = Object.keys(inUse) as StoredFeature[];

type Facts = Pick<TelemetryReport, "people" | "calendars" | "events" | "providers" | "features">;

/** Reads on a connection of its own, in one read-only transaction with a short time limit. */
export async function readFacts(): Promise<Facts> {
  const pool = new Pool({ connectionString: config.db.databaseUrl, max: 1, connectionTimeoutMillis: 5_000,
    query_timeout: STATEMENT_LIMIT_MS + 5_000, application_name: "musubi-telemetry" });
  // A lost connection fails the statement that runs on it.
  pool.on("error", () => {});
  try {
    return await drizzle(pool).transaction(async (tx) => {
      await tx.execute(sql`select set_config('statement_timeout', ${String(STATEMENT_LIMIT_MS)}, true)`);
      const { rows: [sizes] } = await tx.execute<Record<keyof typeof SIZE_RANGES, number>>(sql`select
        ${size(people, SIZE_RANGES.people)} as people,
        ${size(sql`calendars`, SIZE_RANGES.calendars)} as calendars,
        ${size(sql`events where deleted_at is null`, SIZE_RANGES.events)} as events`);
      const yes = async <Name extends string>(names: readonly Name[], from: (name: Name) => SQL) => {
        const { rows: [found] } = await tx.execute<Record<Name, boolean>>(
          sql`select ${sql.join(names.map(name => sql`exists (select 1 from ${from(name)}) as ${sql.identifier(name)}`), sql`, `)}`);
        return names.filter(name => found[name] === true);
      };
      return {
        people: rangeOf(SIZE_RANGES.people, sizes.people),
        calendars: rangeOf(SIZE_RANGES.calendars, sizes.calendars),
        events: rangeOf(SIZE_RANGES.events, sizes.events),
        providers: await yes(PROVIDERS, provider => sql`external_calendars where provider = ${provider} and not disabled`),
        features: [...await yes(STORED, name => inUse[name]), ...(canSendEmail() ? ["email" as const] : [])],
      };
    }, { isolationLevel: "repeatable read", accessMode: "read only" });
  } finally {
    await pool.end();
  }
}
