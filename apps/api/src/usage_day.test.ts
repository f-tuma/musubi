// What may leave the process as a usage statistic: numbers from the list with
// values from the list, and no total that stands for a few people.
import assert from "node:assert/strict";
import type { Metric } from "@sentry/node";
import { USAGE_NUMBERS, usageMetricOnly, usageSeries, type UsageName } from "./usage_numbers";

process.env.DATABASE_URL ??= "postgres://user:pass@localhost:5432/test";
process.env.ENVIRONMENT ??= "test";
process.env.BETTER_AUTH_URL ??= "http://localhost:7531";

async function main() {
  const { publishable, SMALLEST_GROUP } = await import("./usage_day");
  const names = Object.keys(USAGE_NUMBERS) as UsageName[];

  // Every series of the list passes, with nothing added.
  for (const name of names) for (const labels of usageSeries(name)) {
    const metric: Metric = { name, type: "gauge", value: 7, attributes: labels };
    assert.deepEqual(usageMetricOnly(metric), { name, type: "gauge", value: 7, attributes: labels });
  }

  // Whatever else is attached stays here, and only the known SDK attributes go on.
  const passed = usageMetricOnly({ name: "musubi_usage_new_events", type: "gauge", value: 7, unit: "secret unit", attributes: {
    origin: "musubi", "user.id": "u1", "user.email": "a@example.test", "user.name": "Ann", "server.address": "host", title: "Dentist",
    "sentry.release": "musubi@1", "sentry.environment": "production",
  } } as Metric);
  assert.deepEqual(passed, { name: "musubi_usage_new_events", type: "gauge", value: 7,
    attributes: { origin: "musubi", "sentry.release": "musubi@1", "sentry.environment": "production" } });

  // An unknown name, kind, value or attribute value refuses the whole sample.
  const good = { name: "musubi_usage_new_events", type: "gauge", value: 7, attributes: { origin: "musubi" } };
  for (const change of [
    { name: "musubi_users_total" }, { name: "toString" }, { type: "counter" }, { type: "distribution" },
    { value: 1.5 }, { value: -1 }, { value: Number.NaN },
    { attributes: {} }, { attributes: { origin: "Ann's calendar" } }, { attributes: { origin: ["musubi"] } },
  ]) assert.equal(usageMetricOnly({ ...good, ...change } as Metric), null, JSON.stringify(change));

  const count = (name: UsageName, labels: Record<string, string>, value: number, people: number) => ({ name, labels, value, people });
  const values = (samples: ReturnType<typeof publishable>) => samples.map(({ labels, value }) => [...Object.values(labels), value]);

  // Zero is a number, 1 to 4 people are not, however large their total is.
  assert.equal(SMALLEST_GROUP, 5);
  assert.deepEqual(values(publishable([count("musubi_usage_new_events", { origin: "provider" }, 900, 4)], ["musubi_usage_new_events"])), [["musubi", 0]]);
  assert.deepEqual(values(publishable([count("musubi_usage_new_events", { origin: "provider" }, 900, 5)], ["musubi_usage_new_events"])),
    [["musubi", 0], ["provider", 900]]);

  // Seen and not seen add up to everyone who joined, so they hide together.
  assert.deepEqual(values(publishable([
    count("musubi_usage_joined_people", { joined_days_ago: "1-6", seen: "yes" }, 40, 40),
    count("musubi_usage_joined_people", { seen: "no", joined_days_ago: "1-6" }, 2, 2),
    count("musubi_usage_joined_people", { joined_days_ago: "7-29", seen: "yes" }, 9, 9),
  ], ["musubi_usage_joined_people"])), [["7-29", "yes", 9], ["7-29", "no", 0], ["30-89", "yes", 0], ["30-89", "no", 0]]);

  // A count nobody declared is an error, not a new series.
  assert.throws(() => publishable([count("musubi_usage_new_events", { origin: "elsewhere" }, 9, 9)], ["musubi_usage_new_events"]), /outside the list/);
  console.log("usage statistics: allow-list, small groups and complete series passed");
}
main().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
