// The closed form of the anonymous daily report of a self-hosted server. The
// sender and the receiver check against this one list, so a value that is not
// in it neither leaves a server nor enters the project's statistics.
//
// Servers of an older version keep sending the values they know, so the lists
// only grow, and the receiver is updated right after a release that adds a value.
import { z } from "zod";
import type { SyncWorkFailureReason } from "../sync/work_failure";

/** Name of each range and the smallest number in it. The lowest range never tells one from nobody or a few. */
export const SIZE_RANGES = {
  people: { "0-9": 0, "10-49": 10, "50-199": 50, "200-999": 200, "1000+": 1_000 },
  calendars: { "0-49": 0, "50-199": 50, "200-999": 200, "1000+": 1_000 },
  events: { "0-999": 0, "1000-9999": 1_000, "10000-99999": 10_000, "100000+": 100_000 },
} as const;
export const ERROR_RANGES = { "1-9": 1, "10-99": 10, "100+": 100 } as const;

export const ARCHITECTURES = ["x64", "arm64", "other"] as const;
export const PROVIDERS = ["google", "microsoft", "caldav"] as const;
export const FEATURES = [
  "shared_calendars", "tasks", "answers", "event_reminders", "browser_notifications", "email", "pages", "other_servers",
] as const;

/** Why background sync work failed: the reasons it is logged with, without their details. */
const WORK_REASONS = Object.keys({
  "deferred": true, "read-work-changed": true, "read-source-changed": true, "read-lease-lost": true,
  "read-idle": true, "read-cancelled": true, "read-finished": true,
  "work-permit-inactive": true, "work-permit-expired": true, "work-coordinator-closed": true, "work-execution-finished": true,
  "budget-connection-changed": true, "budget-connection-unavailable": true, "budget-context-closed": true, "budget-context-missing": true,
  "provider-authentication": true, "provider-http": true, "database-error": true, "network-error": true, "aborted": true, "deadline": true, "unknown": true,
} satisfies Record<SyncWorkFailureReason, true>) as SyncWorkFailureReason[];

/** Names of the API's own error log records, and `other` for a name that is not listed. */
export const ERROR_CODES = [
  "auth.member_conversion.failed", "auth.member_conversion.unavailable",
  "auth.signup.default_page_failed", "auth.signup.personal_calendar_failed", "auth.signup.settings_failed", "auth.user.release_contact_failed",
  "cleanup.failed", "cleanup.row_unreadable", "cleanup.step_failed", "email.send_failed", "http.request.failed",
  "media.avatar_delete_failed", "metrics.scrape.failed", "metrics.server.failed",
  "notifications.drain_failed", "notifications.drop_failed", "notifications.email_failed", "notifications.queue_failed",
  "oauth.stored_sign_ins_unreadable",
  "realtime.members.notice_failed",
  "reminders.dispatch.failed", "reminders.dispatch.user_failed", "server.singleton_lock_lost",
  "sync.account.failed", "sync.event_outbox.persistence_failed", "sync.event_outbox.scheduler_failed",
  "sync.provider.failed", "sync.push.failed", "sync.scheduler.failed", "sync.task_outbox.persistence_failed", "sync.task.push.failed",
  ...WORK_REASONS.map(reason => `sync.work.failed/${reason}` as const),
  "usage.failed", "other",
] as const;
export type ErrorCode = typeof ERROR_CODES[number];

const range = <Range extends Record<string, number>>(ranges: Range) => z.enum(Object.keys(ranges) as (keyof Range & string)[]);
const subset = <Value extends string>(values: readonly Value[]) =>
  z.array(z.enum(values as readonly [Value, ...Value[]])).max(values.length).refine(list => new Set(list).size === list.length);

const reportForm = z.strictObject({
  format: z.literal(1),
  /** Random, made for one day's report and forgotten with it. The receiver uses it only to count a report that arrives twice once. */
  id: z.string().regex(/^[0-9a-f]{32}$/),
  version: z.string().regex(/^\d{1,3}\.\d{1,3}\.\d{1,4}$/),
  arch: z.enum(ARCHITECTURES),
  people: range(SIZE_RANGES.people),
  calendars: range(SIZE_RANGES.calendars),
  events: range(SIZE_RANGES.events),
  /** Kinds of providers at least one person has connected. */
  providers: subset(PROVIDERS),
  /** Features in use; the ones that are not used are left out. */
  features: subset(FEATURES),
  /** Errors since the last report. */
  errors: z.partialRecord(z.enum(ERROR_CODES), range(ERROR_RANGES)),
});
export type TelemetryReport = z.infer<typeof reportForm>;

/** The report, or null when anything in it is missing, unknown or added. */
export function parseReport(value: unknown): TelemetryReport | null {
  const parsed = reportForm.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** The highest range that starts at or below `count`. */
export function rangeOf<Range extends string>(ranges: Record<Range, number>, count: number): Range {
  const names = (Object.keys(ranges) as Range[]).filter(name => ranges[name] <= count);
  if (!names.length) throw new Error("A count below the lowest range");
  return names.reduce((best, name) => ranges[name] > ranges[best] ? name : best);
}
