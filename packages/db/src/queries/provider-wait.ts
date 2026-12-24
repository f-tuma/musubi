import { PROVIDER_WAIT_LIMIT_MS } from "@musubi/config";
import { sql, type SQL } from "drizzle-orm";

/** When a stored wait ends: at `at`, but at most the provider wait limit after
 * `since`. Every stored provider wait is read through this one expression, so
 * a row stored before the limit existed ends by it too, without a migration. */
export function providerWaitEnd(at: SQL, since: SQL): SQL {
  return sql`least(${at},${since}+${PROVIDER_WAIT_LIMIT_MS}*interval '1 millisecond')`;
}
/** When an event or task delivery is due, counted from its last attempt.
 * attempted_at has no time zone and holds UTC (it is written from a JS Date),
 * so it is read as UTC whatever the session's zone. A row never attempted
 * keeps its time. `row` names the table or its alias. */
export function outboxDueAt(row: "event_outbox" | "task_outbox" | (string & {})): SQL {
  const t = sql.raw(row);
  return providerWaitEnd(sql`${t}.next_attempt_at`, sql`coalesce(${t}.attempted_at at time zone 'UTC',${t}.next_attempt_at)`);
}
/** outboxDueAt for a row already read, in epoch milliseconds: the time a
 * process may hold the delivery in memory. */
export function outboxDueAtMs(row: { nextAttemptAt: Date; attemptedAt: Date | null }): number {
  return Math.min(row.nextAttemptAt.getTime(), row.attemptedAt ? row.attemptedAt.getTime() + PROVIDER_WAIT_LIMIT_MS : Infinity);
}
/** When a running Outlook move is due, counted from its last change, which
 * every claim and deferral writes. `row` names the table or its alias. */
export function outlookMoveDueAt(row = "outlook_moves"): SQL {
  const t = sql.raw(row);
  return providerWaitEnd(sql`${t}.next_attempt_at`, sql`${t}.updated_at`);
}
