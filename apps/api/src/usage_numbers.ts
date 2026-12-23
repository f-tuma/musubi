// The usage statistics: every number, every attribute and every attribute value
// that exists. The daily job fills Prometheus and Rustrak from this list, and
// `usageMetricOnly` lets nothing else out. Definitions, limits and the question
// each number answers: packages/docs/src/content/docs/operations/usage-statistics.mdx.
//
// Loaded by instrument.ts before anything else, so it imports no code.
import type { Metric } from "@sentry/node";

const ORIGINS = ["musubi", "provider"] as const;
const PROVIDERS = ["google", "microsoft", "caldav"] as const;
const HOURS = Array.from({ length: 24 }, (_, hour) => String(hour).padStart(2, "0"));
/** In ISO order, Monday first. */
export const WEEKDAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;

export type UsageLabels = Record<string, string>;
type UsageNumber = {
  help: string;
  labels: Record<string, readonly string[]>;
  /** With this label the parts add up to a whole, so one hidden part hides all of them. */
  whole?: string;
};

export const USAGE_NUMBERS = {
  musubi_usage_active_people: {
    help: "People seen on the finished day, or in the 7 days ending with it.",
    labels: { window: ["day", "week"] },
  },
  musubi_usage_active_people_by_client: {
    help: "People seen in the last 7 days by what they used; one person can be in more than one.",
    labels: { client: ["web", "app", "unknown"] },
  },
  musubi_usage_new_people: { help: "People whose account was created on the finished day.", labels: {} },
  musubi_usage_joined_people: {
    help: "People by days since they joined, and whether they were seen in the last 7 days and at least a day after joining.",
    labels: { joined_days_ago: ["1-6", "7-29", "30-89"], seen: ["yes", "no"] },
    whole: "seen",
  },
  musubi_usage_sharing_people: { help: "People who are in at least one calendar with somebody else.", labels: {} },
  musubi_usage_shared_calendars: {
    help: "Calendars with at least two members, by the number of members.",
    labels: { members: ["2", "3-5", "6+"] },
  },
  musubi_usage_connected_people: {
    help: "People with a calendar of the provider connected, by the state of the connection.",
    labels: { provider: PROVIDERS, state: ["active", "reconnect_required"] },
  },
  musubi_usage_new_events: {
    help: "Events created on the finished day, by where they were created.",
    labels: { origin: ORIGINS },
  },
  musubi_usage_new_tasks: {
    help: "Tasks created on the finished day, by where they were created.",
    labels: { origin: ORIGINS },
  },
  musubi_usage_sync_runs: {
    help: "Account sync runs on the finished day.",
    labels: { provider: PROVIDERS, outcome: ["success", "failed", "deferred"] },
  },
  musubi_usage_provider_writes: {
    help: "Changes to events and tasks made on the finished day for a provider, by their result when they were counted.",
    labels: { provider: PROVIDERS, result: ["done", "conflict", "failed", "cancelled", "open"] },
  },
  musubi_usage_feature_people: {
    help: "People who used the feature in the last 28 days.",
    labels: { feature: ["events", "tasks", "rsvp", "reminders"] },
  },
  musubi_usage_created_events_by_hour: {
    help: "Events created in Musubi in the last 28 days, by hour in the creator's time zone.",
    labels: { hour: HOURS },
  },
  musubi_usage_created_events_by_weekday: {
    help: "Events created in Musubi in the last 28 days, by weekday in the creator's time zone.",
    labels: { weekday: WEEKDAYS },
  },
  musubi_usage_planned_events_by_hour: {
    help: "One-off timed events that started in the last 28 days, by their local hour.",
    labels: { hour: HOURS },
  },
  musubi_usage_planned_events_by_weekday: {
    help: "One-off timed events that started in the last 28 days, by their local weekday.",
    labels: { weekday: WEEKDAYS },
  },
  musubi_usage_events_held: { help: "One-off timed events that started on the finished day, in their local time.", labels: {} },
  musubi_usage_snapshot_complete: {
    help: "Whether this part of the finished day was counted; 0 explains a missing number, 1 with a missing number means fewer than 5 people.",
    labels: { part: ["people", "content", "sync"] },
  },
} satisfies Record<string, UsageNumber>;

export type UsageName = keyof typeof USAGE_NUMBERS;
export type UsageSample = { name: UsageName; labels: UsageLabels; value: number };

const NUMBERS = new Map<string, UsageNumber>(Object.entries(USAGE_NUMBERS));
/** The label whose values add up to a whole, if the number has one. */
export const wholeLabel = (name: UsageName) => NUMBERS.get(name)?.whole;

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
