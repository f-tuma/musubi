// Usage statistics of each finished UTC day and week, computed once and given
// to Prometheus and, with SENTRY_DSN, to Rustrak. Musubi has one API process
// per database; the claimed cursors also keep a restart from sending twice.
import * as Sentry from "@sentry/node";
import { Gauge } from "prom-client";
import { logger } from "@musubi/config";
import { claimDispatchCursor, getDispatchCursor } from "@musubi/db";
import { metricsRegistry } from "./metrics";
import { monitored, unlessStopping } from "./scheduling";
import { countUsage, DAY_MS, PERIOD_MS, type UsageCount } from "./usage_day_queries";
import { SMALLEST_GROUP, USAGE_NUMBERS, usageNumber, usageSeries, type UsageLabels, type UsageName, type UsagePeriod, type UsageSample } from "./usage_numbers";
import { takeSyncRuns, watchSyncRuns } from "./usage_sync";
import { rememberActiveDay, takeWeekDays, weekSettlesDay, weekSettlesGroup, type WeekGroup } from "./usage_week";

/** After midnight the numbers settle before they are read. */
const START_DELAY_MS = 5_000;
/**
 * Until then who was seen in the period can still be told from the session
 * rows: in a simulated day of people around the world, 5 minutes add 0.2 % who
 * came only after midnight, an hour adds 2 %.
 */
export const ON_TIME_MS = 5 * 60 * 1000;
/** 1 January 1970 was a Thursday; weeks end when a Monday begins. */
const FIRST_END: Record<UsagePeriod, number> = { day: 0, week: 4 * DAY_MS };
const CURSOR: Record<UsagePeriod, string> = { day: "usage-day", week: "usage-week" };

/** When the last finished day or week ended. */
const periodEnd = (period: UsagePeriod, now: number) =>
  Math.floor((now - FIRST_END[period]) / PERIOD_MS[period]) * PERIOD_MS[period] + FIRST_END[period];

const NAMES = Object.keys(USAGE_NUMBERS) as UsageName[];
const gauges = new Map(NAMES.map(name => [name, new Gauge({
  name, help: USAGE_NUMBERS[name].help, labelNames: Object.keys(USAGE_NUMBERS[name].labels), registers: [metricsRegistry],
})]));
const starts: Record<UsagePeriod, Gauge> = {
  day: new Gauge({ name: "musubi_usage_day_start_timestamp_seconds",
    help: "Start of the UTC day the daily musubi_usage_ gauges describe.", registers: [metricsRegistry] }),
  week: new Gauge({ name: "musubi_usage_week_start_timestamp_seconds",
    help: "Start of the UTC week the weekly musubi_usage_ gauges describe.", registers: [metricsRegistry] }),
};

const COMPLETE = "musubi_usage_snapshot_complete";
const SYNC = "musubi_usage_sync_runs";
const ACTIVE = "musubi_usage_active_people";
const ACTIVE_WEEK = "musubi_usage_active_people_week";
const NEW = "musubi_usage_new_people";
const JOINED = "musubi_usage_joined_people";
/** What the database counts for the period. */
const counted = (period: UsagePeriod, onTime: boolean) => NAMES.filter(name =>
  name !== COMPLETE && name !== SYNC && usageNumber(name).period === period && (onTime || !usageNumber(name).onTime));

/** A number without labels would read 0 when nothing was counted. */
function clearGauges(period: UsagePeriod) {
  for (const name of NAMES) {
    if (name === COMPLETE || usageNumber(name).period !== period) continue;
    gauges.get(name)!.reset();
    if (!Object.keys(usageNumber(name).labels).length) gauges.get(name)!.set(NaN);
  }
  starts[period].set(NaN);
}
clearGauges("day");
clearGauges("week");

const seriesKey = (name: string, labels: UsageLabels) => JSON.stringify([name, ...Object.entries(labels).sort().flat()]);

type Part = UsageSample & { people: number; leftOutBeside: boolean };
const isSmall = ({ people }: Part) => people > 0 && people < SMALLEST_GROUP;

/**
 * Parts of a known total. Leaving out only the small ones would give them back
 * as the rest of the total, so the smallest of the others stays out with them.
 * With no other to join them, the rest is small parts only, and nothing goes out.
 */
function publishableParts(parts: Part[]): Part[] {
  const small = parts.some(isSmall);
  if (!small && !parts.some(part => part.leftOutBeside)) return parts;
  const large = parts.filter(part => part.people >= SMALLEST_GROUP);
  if (!large.length) return [];
  const second = large.reduce((least, part) => part.people < least.people ? part : least);
  return parts.filter(part => !isSmall(part) && part !== second);
}

/**
 * What may be published of the counts: every series of the counted numbers,
 * zero where nothing was found, nothing where 1 to 4 people are behind it or
 * could be worked out from the rest.
 */
export function publishable(counts: UsageCount[], names: readonly UsageName[]): UsageSample[] {
  const found = new Map(counts.map(count => [seriesKey(count.name, count.labels), count]));
  const samples = names.flatMap((name) => {
    const series = usageSeries(name).map((labels): Part => {
      const key = seriesKey(name, labels);
      const { value, people, leftOutBeside = false } = found.get(key) ?? { value: 0, people: 0 };
      found.delete(key);
      return { name, labels, value, people, leftOutBeside };
    });
    const { partsOf } = usageNumber(name);
    if (!partsOf) return series.filter(part => !isSmall(part));
    const totals = new Map<string, Part[]>();
    for (const part of series) {
      const total = seriesKey(name, { ...part.labels, [partsOf]: "" });
      totals.set(total, [...totals.get(total) ?? [], part]);
    }
    return [...totals.values()].flatMap(publishableParts);
  });
  if (found.size) throw new Error(`Usage counts outside the list: ${[...found.keys()].join(", ")}`);
  return samples.map(({ name, labels, value }) => ({ name, labels, value }));
}

/**
 * The week's samples, without its active people when they would settle a value
 * that was left out: a day's active people, or how many of the new people or of
 * those who joined in one earlier week were seen.
 */
export function publishableWeek(start: number, counts: UsageCount[], samples: UsageSample[]): UsageSample[] {
  const week = counts.find(({ name }) => name === ACTIVE_WEEK);
  if (!week) return samples;
  if (!week.lastSeen) throw new Error("The week's active people came without their days");
  const peopleIn = (name: UsageName, labels: UsageLabels) => counts.find(count => seriesKey(count.name, count.labels) === seriesKey(name, labels))?.people ?? 0;
  const group = (name: UsageName, labels: UsageLabels, least: number): WeekGroup => {
    const sample = samples.find(({ name: other, labels: own }) => seriesKey(other, own) === seriesKey(name, labels));
    return sample ? { published: sample.value } : { least };
  };
  const groups = [group(NEW, {}, 1), ...usageNumber(JOINED).labels.joined_weeks_ago.map((joined_weeks_ago) => {
    // Of 5 or more who joined, a hidden part means that at least one was seen. Of fewer, maybe nobody.
    const joined = peopleIn(JOINED, { joined_weeks_ago, seen: "yes" }) + peopleIn(JOINED, { joined_weeks_ago, seen: "no" });
    return group(JOINED, { joined_weeks_ago, seen: "yes" }, joined < SMALLEST_GROUP ? 0 : 1);
  })];
  const settled = weekSettlesDay(takeWeekDays(start, week.lastSeen)) || weekSettlesGroup(week.people, groups);
  return settled ? samples.filter(({ name }) => name !== ACTIVE_WEEK) : samples;
}

function publish(period: UsagePeriod, start: number, samples: UsageSample[]) {
  clearGauges(period);
  starts[period].set(start / 1000);
  for (const { name, labels, value } of samples) {
    gauges.get(name)!.set(labels, value);
    Sentry.metrics.gauge(name, value, { attributes: labels });
  }
}

/**
 * Counts and publishes the last finished day or week, unless that was done
 * before. It is claimed before it is sent: a crash in between leaves a gap,
 * never a second sample. A failed count is claimed too and published as
 * incomplete.
 */
export async function recordUsage(period: UsagePeriod, now = new Date(), count = countUsage): Promise<"recorded" | "done before"> {
  const end = periodEnd(period, now.getTime());
  const start = end - PERIOD_MS[period];
  const onTime = now.getTime() - end <= ON_TIME_MS;

  const last = await getDispatchCursor(CURSOR[period]);
  if (last && last.getTime() >= start) return "done before";

  let counts: UsageCount[] = [];
  let samples: UsageSample[] = [];
  let failure: unknown;
  const sync = period === "day" ? takeSyncRuns(start) : null;
  try {
    counts = await count(period, new Date(end), onTime);
    samples = publishable([...counts, ...sync ?? []], [...counted(period, onTime), ...(sync ? [SYNC] as const : [])]);
    if (period === "week") samples = publishableWeek(start, counts, samples);
  } catch (error) {
    failure = error;
  }
  const done = !failure;
  const complete: Record<string, boolean> = period === "day"
    ? { people: done && onTime, content: done, sync: done && sync !== null }
    : { week_people: done && onTime, week_content: done };
  if (!await claimDispatchCursor(CURSOR[period], new Date(start))) return "done before";
  const active = failure ? undefined : counts.find(({ name }) => name === ACTIVE);
  if (active) rememberActiveDay(start, active.people);
  publish(period, start, [...samples, ...Object.entries(complete).map(([part, yes]) =>
    ({ name: COMPLETE, labels: { part }, value: Number(yes) }) as const)]);
  if (failure) throw failure;
  logger.info("usage.recorded", { period, start: new Date(start).toISOString().slice(0, 10), samples: samples.length, ...complete });
  return "recorded";
}

const run = monitored("musubi-usage-day", DAY_MS / 60_000, async () => {
  const failures: unknown[] = [];
  for (const period of ["day", "week"] as const) {
    try {
      await recordUsage(period);
    } catch (error) {
      logger.error("usage.failed", { period, error });
      failures.push(error);
    }
  }
  // Both are logged; the check-in needs to know only that the run failed.
  if (failures.length) throw failures[0];
});

/** One run now, for a period that ended while the API was down, then one after every midnight UTC. */
export function startUsage() {
  watchSyncRuns();
  const next = async () => {
    const ended = periodEnd("day", Date.now());
    await unlessStopping(run);
    setTimeout(() => void next(), Math.max(0, ended + DAY_MS + START_DELAY_MS - Date.now()));
  };
  void next();
}
