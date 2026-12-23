// Usage statistics of each finished UTC day, computed once and given to
// Prometheus and, with SENTRY_DSN, to Rustrak. Musubi has one API process per
// database; the claimed cursor also keeps a restart from sending a day twice.
import * as Sentry from "@sentry/node";
import { Gauge } from "prom-client";
import { logger } from "@musubi/config";
import { claimDispatchCursor, getDispatchCursor } from "@musubi/db";
import { metricsRegistry, syncRunTotals } from "./metrics";
import { monitored } from "./scheduling";
import { countUsageDay, type UsageCount } from "./usage_day_queries";
import { USAGE_NUMBERS, usageSeries, wholeLabel, type UsageLabels, type UsageName, type UsageSample } from "./usage_numbers";

const DAY_MS = 24 * 60 * 60 * 1000;
const CURSOR = "usage-day";
/** A total with fewer people behind it, but not zero, is never published. */
export const SMALLEST_GROUP = 5;
/** After midnight the numbers settle before they are read. */
const START_DELAY_MS = 5_000;
/**
 * Until then who was seen on the day can still be told from the session rows:
 * in a simulated day of people around the world, 5 minutes add 0.2 % who came
 * only after midnight, an hour adds 2 %.
 */
export const ON_TIME_MS = 5 * 60 * 1000;

const gauges = new Map((Object.keys(USAGE_NUMBERS) as UsageName[]).map(name => [name, new Gauge({
  name, help: USAGE_NUMBERS[name].help, labelNames: Object.keys(USAGE_NUMBERS[name].labels), registers: [metricsRegistry],
})]));
const dayStart = new Gauge({ name: "musubi_usage_day_start_timestamp_seconds",
  help: "Start of the UTC day the musubi_usage_ gauges describe.", registers: [metricsRegistry] });

/** A number without labels would read 0 when nothing was counted. */
function clearGauges() {
  for (const [name, gauge] of gauges) {
    gauge.reset();
    if (!Object.keys(USAGE_NUMBERS[name].labels).length) gauge.set(NaN);
  }
  dayStart.set(NaN);
}
clearGauges();

const seriesKey = (name: string, labels: UsageLabels) => JSON.stringify([name, ...Object.entries(labels).sort().flat()]);

/**
 * What may be published of the counts: every series of the counted numbers,
 * zero where nothing was found, nothing where 1 to 4 people are behind it.
 */
export function publishable(counts: UsageCount[], names: readonly UsageName[]): UsageSample[] {
  const found = new Map(counts.map(count => [seriesKey(count.name, count.labels), count]));
  const samples = names.flatMap((name) => {
    const series = usageSeries(name).map((labels) => {
      const key = seriesKey(name, labels);
      const { value, people } = found.get(key) ?? { value: 0, people: 0 };
      found.delete(key);
      return { name, labels, value, hidden: people > 0 && people < SMALLEST_GROUP };
    });
    const whole = wholeLabel(name);
    const group = ({ labels }: { labels: UsageLabels }) =>
      seriesKey(name, Object.fromEntries(Object.entries(labels).filter(([label]) => label !== whole)));
    const hidden = new Set(series.filter(sample => sample.hidden).map(group));
    return series.filter(sample => !hidden.has(group(sample)))
      .map(({ name, labels, value }) => ({ name, labels, value }));
  });
  if (found.size) throw new Error(`Usage counts outside the list: ${[...found.keys()].join(", ")}`);
  return samples;
}

const ACTIVE: UsageName[] = ["musubi_usage_active_people", "musubi_usage_active_people_by_client", "musubi_usage_joined_people"];
const OWN_SOURCE: UsageName[] = ["musubi_usage_sync_runs", "musubi_usage_snapshot_complete"];
const CONTENT = [...gauges.keys()].filter(name => !ACTIVE.includes(name) && !OWN_SOURCE.includes(name));

type SyncTotals = Awaited<ReturnType<typeof syncRunTotals>>;
/** The run counters as they were when a day began, or undefined if this process did not see it begin. */
let syncMark: { day: number; totals: SyncTotals } | undefined;

/** The day's runs, each with the people who have that provider connected. */
function syncCounts(before: SyncTotals, after: SyncTotals, counts: UsageCount[]): UsageCount[] {
  const connected = (provider: string) => counts
    .filter(count => count.name === "musubi_usage_connected_people" && count.labels.provider === provider)
    .reduce((sum, count) => sum + count.people, 0);
  const total = (totals: SyncTotals, labels: UsageLabels) =>
    totals.find(row => row.labels.provider === labels.provider && row.labels.outcome === labels.outcome)?.value ?? 0;
  return usageSeries("musubi_usage_sync_runs").map((labels) => {
    const value = total(after, labels) - total(before, labels);
    // Runs whose person has meanwhile disconnected still belong to somebody.
    return { name: "musubi_usage_sync_runs", labels, value, people: value ? Math.max(1, connected(labels.provider)) : 0 };
  });
}

function publish(day: number, samples: UsageSample[]) {
  clearGauges();
  dayStart.set(day / 1000);
  for (const { name, labels, value } of samples) {
    gauges.get(name)!.set(labels, value);
    Sentry.metrics.gauge(name, value, { attributes: labels });
  }
}

/**
 * Counts and publishes the last finished day, unless that was done before. A
 * day is claimed before it is sent: a crash in between leaves a gap, never a
 * second sample. A failed count is claimed too and published as incomplete.
 */
export async function recordUsageDay(now = new Date(), count = countUsageDay): Promise<"recorded" | "done before"> {
  const end = Math.floor(now.getTime() / DAY_MS) * DAY_MS;
  const day = end - DAY_MS;
  const onTime = now.getTime() - end <= ON_TIME_MS;
  const totals = await syncRunTotals();
  const mark = syncMark;
  if (mark?.day !== end) syncMark = onTime ? { day: end, totals } : undefined;

  const last = await getDispatchCursor(CURSOR);
  if (last && last.getTime() >= day) return "done before";

  const samples: UsageSample[] = [];
  const complete = { people: false, content: false, sync: false };
  let failure: unknown;
  try {
    const counts = await count(new Date(end), onTime);
    const sync = onTime && mark?.day === day ? syncCounts(mark.totals, totals, counts) : null;
    samples.push(...publishable([...counts, ...sync ?? []],
      [...CONTENT, ...(onTime ? ACTIVE : []), ...(sync ? ["musubi_usage_sync_runs" as const] : [])]));
    Object.assign(complete, { people: onTime, content: true, sync: sync !== null });
  } catch (error) {
    failure = error;
  }
  if (!await claimDispatchCursor(CURSOR, new Date(day))) return "done before";
  publish(day, [...samples, ...Object.entries(complete).map(([part, done]) =>
    ({ name: "musubi_usage_snapshot_complete" as const, labels: { part }, value: Number(done) }))]);
  if (failure) throw failure;
  logger.info("usage.day.recorded", { day: new Date(day).toISOString().slice(0, 10), samples: samples.length, ...complete });
  return "recorded";
}

const run = monitored("musubi-usage-day", DAY_MS / 60_000, async () => {
  try {
    await recordUsageDay();
  } catch (error) {
    logger.error("usage.day.failed", { error });
    throw error;
  }
});

/** One run now, for a day that ended while the API was down, then one after every midnight UTC. */
export function startUsageDays() {
  const next = async () => {
    const ended = Math.floor(Date.now() / DAY_MS) * DAY_MS;
    await run();
    setTimeout(() => void next(), Math.max(0, ended + DAY_MS + START_DELAY_MS - Date.now()));
  };
  void next();
}
