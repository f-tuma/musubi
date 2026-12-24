// What may leave the process as a usage statistic: numbers from the list with
// values from the list, and no total that stands for a few people.
import assert from "node:assert/strict";
import type { Metric } from "@sentry/node";
import { SMALLEST_GROUP, USAGE_NUMBERS, usageMetricOnly, usageSeries, type UsageName } from "./usage_numbers";

process.env.DATABASE_URL ??= "postgres://user:pass@localhost:5432/test";
process.env.ENVIRONMENT ??= "test";
process.env.BETTER_AUTH_URL ??= "http://localhost:7531";

async function main() {
  const { publishable } = await import("./usage_day");
  const names = Object.keys(USAGE_NUMBERS) as UsageName[];

  // Every series of the list passes, with nothing added.
  for (const name of names) for (const labels of usageSeries(name)) {
    const metric: Metric = { name, type: "gauge", value: 7, attributes: labels };
    assert.deepEqual(usageMetricOnly(metric), { name, type: "gauge", value: 7, attributes: labels });
  }

  // Whatever else is attached stays here, and only the known SDK attributes go on.
  const passed = usageMetricOnly({ name: "musubi_usage_connected_people", type: "gauge", value: 7, unit: "secret unit", attributes: {
    provider: "google", "user.id": "u1", "user.email": "a@example.test", "user.name": "Ann", "server.address": "host", title: "Dentist",
    "sentry.release": "musubi@1", "sentry.environment": "production",
  } } as Metric);
  assert.deepEqual(passed, { name: "musubi_usage_connected_people", type: "gauge", value: 7,
    attributes: { provider: "google", "sentry.release": "musubi@1", "sentry.environment": "production" } });

  // An unknown name, kind, value or attribute value refuses the whole sample.
  const good = { name: "musubi_usage_connected_people", type: "gauge", value: 7, attributes: { provider: "google" } };
  for (const change of [
    { name: "musubi_users_total" }, { name: "toString" }, { type: "counter" }, { type: "distribution" },
    { value: 1.5 }, { value: -1 }, { value: Number.NaN },
    { attributes: {} }, { attributes: { provider: "Ann's calendar" } }, { attributes: { provider: ["google"] } },
  ]) assert.equal(usageMetricOnly({ ...good, ...change } as Metric), null, JSON.stringify(change));

  const count = (name: UsageName, labels: Record<string, string>, value: number, people: number) => ({ name, labels, value, people });
  const values = (samples: ReturnType<typeof publishable>) => samples.map(({ labels, value }) => [...Object.values(labels), value]);

  // Zero is a number, 1 to 4 people are not, however large their total is.
  assert.equal(SMALLEST_GROUP, 5);
  assert.deepEqual(values(publishable([count("musubi_usage_new_events", {}, 900, 4)], ["musubi_usage_new_events"])), []);
  assert.deepEqual(values(publishable([count("musubi_usage_new_events", {}, 900, 5)], ["musubi_usage_new_events"])), [[900]]);
  assert.deepEqual(values(publishable([count("musubi_usage_new_events", {}, 0, 0)], ["musubi_usage_new_events"])), [[0]]);

  // Seen and not seen add up to everyone who joined that week, so they hide together.
  assert.deepEqual(values(publishable([
    count("musubi_usage_joined_people", { joined_weeks_ago: "1", seen: "yes" }, 40, 40),
    count("musubi_usage_joined_people", { seen: "no", joined_weeks_ago: "1" }, 2, 2),
    count("musubi_usage_joined_people", { joined_weeks_ago: "4", seen: "yes" }, 9, 9),
  ], ["musubi_usage_joined_people"])), [["4", "yes", 9], ["4", "no", 0], ["12", "yes", 0], ["12", "no", 0]]);

  // A small part takes the smallest other one with it, or the total gives it back.
  const clients = (...parts: [string, number][]) => values(publishable(
    parts.map(([client, people]) => count("musubi_usage_active_people_by_client", { client }, people, people)), ["musubi_usage_active_people_by_client"]));
  assert.deepEqual(clients(["web", 30], ["app", 12], ["both", 3]), [["web", 30], ["unknown", 0]]);
  assert.deepEqual(clients(["web", 30], ["app", 12], ["both", 5]), [["web", 30], ["app", 12], ["both", 5], ["unknown", 0]]);
  assert.deepEqual(clients(["web", 3], ["app", 4]), [], "small parts alone would be the whole rest");

  // The week's hours add up to its days: a day left out there keeps an hour out here.
  const hours = (leftOutBeside: boolean) => values(publishable([["08", 20], ["09", 6]].map(([hour, people]) =>
    ({ ...count("musubi_usage_created_events_by_hour", { hour: String(hour) }, Number(people) * 2, Number(people)), leftOutBeside })), ["musubi_usage_created_events_by_hour"])).filter(([, value]) => value);
  assert.deepEqual(hours(false), [["08", 40], ["09", 12]]);
  assert.deepEqual(hours(true), [["08", 40]]);

  // The week's active people next to its days. Every possible week of three days
  // is grouped by what somebody outside would see of it, a restart included:
  // no hidden day may have the same value in all weeks that look alike.
  const { weekSettlesDay, weekSettlesGroup } = await import("./usage_week");
  const small = (people: number) => people > 0 && people < SMALLEST_GROUP;
  const range = (from: number, to: number) => Array.from({ length: Math.max(0, to - from + 1) }, (_, index) => from + index);
  /** How many views give a hidden value away. */
  const settledViews = (worlds: { hidden: (number | null)[]; view: string }[]) => {
    const views = new Map<string, Set<number>[]>();
    for (const { hidden, view } of worlds) {
      const values = views.get(view) ?? hidden.map(() => new Set<number>());
      views.set(view, values);
      hidden.forEach((value, index) => { if (value !== null) values[index].add(value); });
    }
    return [...views.values()].filter(values => values.some(({ size }) => size === 1)).length;
  };
  type Rule = (days: { active: number | undefined; lastSeen: number }[]) => boolean;
  const weeks = (staysOut: Rule) => {
    const worlds: { hidden: (number | null)[]; view: string }[] = [];
    // Whoever was seen on a day was seen last on it or on a later one.
    for (const c of range(0, 6)) for (const lastB of range(0, 6)) for (const b of range(lastB, Math.min(6, lastB + c)))
      for (const lastA of range(0, 6)) for (const a of range(lastA, Math.min(6, lastA + lastB + c))) for (const restart of range(0, 3)) {
        const days = [[a, lastA], [b, lastB], [c, c]].map(([active, lastSeen], index) => ({ active: index < restart ? undefined : active, lastSeen }));
        const week = lastA + lastB + c;
        const out = small(week) || staysOut(days);
        worlds.push({ hidden: [a, b, c].map(day => small(day) ? day : null), view: JSON.stringify([restart, [a, b, c].map(day => small(day) ? "hidden" : day), out ? "hidden" : week]) });
      }
    return settledViews(worlds);
  };
  assert.equal(weeks(weekSettlesDay), 0);
  assert.ok(weeks(() => false) > 0, "a week that always goes out gives days away");
  assert.ok(weeks(days => days.some(day => small(day.active ?? 0)) && days.every(({ active, lastSeen }) => (small(active ?? 0) ? 4 : active) === lastSeen)) > 0,
    "a week that stays out only when it settles a day says so by staying out");
  assert.equal(weekSettlesDay([{ active: 30, lastSeen: 2 }, { active: 3, lastSeen: 1 }, { active: 20, lastSeen: 20 }]), false, "an ordinary week with a small day goes out");

  // The same for the new people and those of eight who joined earlier and came back, in weeks of up to 25.
  const groups = (rule: typeof weekSettlesGroup) => settledViews(range(0, 8).flatMap(back => range(0, 6).flatMap(fresh => range(0, 25 - back - fresh).map((others) => {
    const week = back + fresh + others, backHidden = small(back) || small(8 - back);
    const out = small(week) || rule(week, [backHidden ? { least: 1 } : { published: back }, small(fresh) ? { least: 1 } : { published: fresh }]);
    return { hidden: [backHidden ? back : null, small(fresh) ? fresh : null], view: JSON.stringify([backHidden ? "hidden" : back, small(fresh) ? "hidden" : fresh, out ? "hidden" : week]) };
  }))));
  assert.equal(groups(weekSettlesGroup), 0);
  assert.ok(groups(() => false) > 0, "a week that always goes out gives groups away");

  // Sync runs keep who is behind them, only while this process sees the whole day.
  const { recordUsageSyncRun, takeSyncRuns, watchSyncRuns } = await import("./usage_sync");
  const DAY = 24 * 3600_000;
  const runs = (day: number) => takeSyncRuns(day)?.filter(({ value }) => value).map(({ labels, value, people }) => [labels.provider, labels.outcome, value, people]) ?? null;
  watchSyncRuns(DAY - 1);
  for (const [user, now] of [["ann", DAY - 1], ["ann", DAY], ["ann", 2 * DAY - 1], ["bob", 2 * DAY - 1], ["ann", 2 * DAY]] as const) recordUsageSyncRun(user, "google", "failed", now);
  assert.equal(runs(0), null, "the process started during that day");
  assert.deepEqual(runs(DAY), [["google", "failed", 3, 2]]);
  assert.deepEqual(runs(DAY), [], "a day is given out once");
  assert.deepEqual(runs(2 * DAY), [["google", "failed", 1, 1]]);

  // A count nobody declared is an error, not a new series.
  assert.throws(() => publishable([count("musubi_usage_connected_people", { provider: "elsewhere" }, 9, 9)], ["musubi_usage_connected_people"]), /outside the list/);
  console.log("usage statistics: allow-list, small groups and complete series passed");
}
main().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
