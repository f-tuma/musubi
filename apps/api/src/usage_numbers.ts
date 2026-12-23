// The usage statistics: every number, every attribute and every attribute value
// that exists. The daily and weekly count fills Prometheus and Rustrak from this
// list, and `usageMetricOnly` lets nothing else out. Definitions, limits and the
// question each number answers: packages/docs/src/content/docs/operations/usage-statistics.mdx.
//
// Loaded by instrument.ts before anything else, so it imports no code.
import type { Metric } from "@sentry/node";

const ORIGINS = ["musubi", "provider"] as const;
const PROVIDERS = ["google", "microsoft", "caldav"] as const;
const HOURS = Array.from({ length: 24 }, (_, hour) => String(hour).padStart(2, "0"));
const WEEKDAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;

/** A total with fewer people behind it, but not zero, is never published. */
export const SMALLEST_GROUP = 5;

export type UsagePeriod = "day" | "week";
export type UsageLabels = Record<string, string>;
type UsageNumber = {
  help: string;
  /**
   * The finished UTC day, or the finished week from Monday to Sunday UTC. A
   * quantity has one period, so no two windows of it overlap and subtracting
   * them gives back nothing that was left out. Active people have both, because
   * the week is not the sum of its days; usage_week.ts says when it stays out.
   */
  period: UsagePeriod;
  labels: Record<string, readonly string[]>;
  /** Can be told only right after the period: its rows keep just the last use. */
  onTime?: true;
  /** Values of this label add up to a total that is known from elsewhere, so a part is never left out alone. */
  partsOf?: string;
};

export const USAGE_NUMBERS = {
  musubi_usage_active_people: { help: "People seen on the finished day.", period: "day", onTime: true, labels: {} },
  musubi_usage_active_people_by_client: {
    help: "People seen on the finished day by what they used; everybody is in one part.",
    period: "day", onTime: true, labels: { client: ["web", "app", "both", "unknown"] }, partsOf: "client",
  },
  musubi_usage_sharing_people: { help: "People who are in at least one calendar with somebody else.", period: "day", labels: {} },
  musubi_usage_shared_calendars: {
    help: "Calendars with at least two members, by the number of members.",
    period: "day", labels: { members: ["2", "3-5", "6+"] },
  },
  musubi_usage_connected_people: {
    help: "People with a calendar of the provider connected.",
    period: "day", labels: { provider: PROVIDERS },
  },
  musubi_usage_reconnect_people: {
    help: "Those of the connected people whose connection waits for them to sign in again.",
    period: "day", labels: { provider: PROVIDERS },
  },
  musubi_usage_new_events: {
    help: "Events created on the finished day, by where they were created.",
    period: "day", labels: { origin: ORIGINS },
  },
  musubi_usage_new_tasks: {
    help: "Tasks created on the finished day, by where they were created.",
    period: "day", labels: { origin: ORIGINS },
  },
  musubi_usage_sync_runs: {
    help: "Account sync runs on the finished day.",
    period: "day", labels: { provider: PROVIDERS, outcome: ["success", "failed", "deferred"] },
  },
  musubi_usage_provider_writes: {
    help: "Changes to events and tasks made on the finished day for a provider, by their result when they were counted.",
    period: "day", labels: { provider: PROVIDERS, result: ["done", "conflict", "failed", "cancelled", "open"] },
  },
  musubi_usage_active_people_week: {
    help: "People seen in the finished week; somebody seen on several days counts once.", period: "week", onTime: true, labels: {},
  },
  musubi_usage_new_people: { help: "People whose account was created in the finished week.", period: "week", labels: {} },
  musubi_usage_joined_people: {
    help: "People who joined in the week that many weeks earlier, and whether they were seen in the finished week and at least a day after joining.",
    period: "week", onTime: true, labels: { joined_weeks_ago: ["1", "4", "12"], seen: ["yes", "no"] }, partsOf: "seen",
  },
  musubi_usage_feature_people: {
    help: "People who used the feature in the finished week.",
    period: "week", onTime: true, labels: { feature: ["events", "tasks", "rsvp", "reminders"] },
  },
  musubi_usage_created_events_by_hour: {
    help: "Events created in Musubi in the finished week, by hour in the creator's time zone.",
    period: "week", labels: { hour: HOURS }, partsOf: "hour",
  },
  musubi_usage_planned_events_by_hour: {
    help: "One-off timed events that started in the finished week, by their local hour.",
    period: "week", labels: { hour: HOURS }, partsOf: "hour",
  },
  musubi_usage_planned_events_by_weekday: {
    help: "One-off timed events that started in the finished week, by their local weekday.",
    period: "week", labels: { weekday: WEEKDAYS }, partsOf: "weekday",
  },
  musubi_usage_snapshot_complete: {
    help: "Whether this part of the finished day or week was counted; 0 explains a missing number, 1 with a missing number means a small group.",
    period: "day", labels: { part: ["people", "content", "sync", "week_people", "week_content"] },
  },
} satisfies Record<string, UsageNumber>;

export type UsageName = keyof typeof USAGE_NUMBERS;
export type UsageSample = { name: UsageName; labels: UsageLabels; value: number };

const NUMBERS = new Map<string, UsageNumber>(Object.entries(USAGE_NUMBERS));
export const usageNumber = (name: UsageName): UsageNumber => USAGE_NUMBERS[name];

/** Every combination of the number's attribute values. */
export function usageSeries(name: UsageName): UsageLabels[] {
  return Object.entries<readonly string[]>(USAGE_NUMBERS[name].labels).reduce<UsageLabels[]>(
    (series, [label, values]) => series.flatMap(labels => values.map(value => ({ ...labels, [label]: value }))), [{}]);
}

// Which version and server measured it. The SDK adds them; both are configuration.
const SDK_ATTRIBUTES = ["sentry.release", "sentry.environment", "sentry.sdk.name", "sentry.sdk.version"];

/**
 * `beforeSendMetric`. Passes a number from the list with exactly its attributes,
 * each with a value from the list. Any other metric is dropped, and so is any
 * other attribute, whoever added it.
 */
export function usageMetricOnly(metric: Metric): Metric | null {
  const definition = NUMBERS.get(metric.name);
  if (!definition || metric.type !== "gauge" || !Number.isSafeInteger(metric.value) || Number(metric.value) < 0) return null;
  const given = metric.attributes ?? {};
  const attributes: Record<string, unknown> = {};
  for (const [label, allowed] of Object.entries(definition.labels)) {
    const value = given[label];
    if (typeof value !== "string" || !allowed.includes(value)) return null;
    attributes[label] = value;
  }
  for (const key of SDK_ATTRIBUTES) if (typeof given[key] === "string") attributes[key] = given[key];
  return { name: metric.name, type: metric.type, value: metric.value, attributes };
}
