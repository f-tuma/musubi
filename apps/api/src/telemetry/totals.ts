// Turns one finished day of reports into totals, the only thing that is passed
// on to the project's Rustrak: how many servers sent each value.
import { createHash } from "node:crypto";
import type { TelemetryReport } from "./report";

/** More versions than this in one day are not real; the rarest are counted as `other`. */
export const MOST_VERSIONS = 25;
/** Samples in one envelope, far below the 1 MiB Rustrak takes for one item. */
const SAMPLES_PER_ENVELOPE = 1_000;

export type Total = { name: string; value: number; attributes: Record<string, string> };

export function dayTotals(reports: readonly TelemetryReport[]): Total[] {
  const versions = new Map<string, number>();
  for (const { version } of reports) versions.set(version, (versions.get(version) ?? 0) + 1);
  const kept = new Set([...versions].sort((a, b) => b[1] - a[1]).slice(0, MOST_VERSIONS).map(([version]) => version));

  const totals = new Map<string, Total>();
  const add = (name: string, attributes: Record<string, string>) => {
    const key = JSON.stringify([name, ...Object.values(attributes)]);
    const total = totals.get(key) ?? { name, value: 0, attributes };
    total.value += 1;
    totals.set(key, total);
  };
  for (const report of reports) {
    const version = kept.has(report.version) ? report.version : "other";
    add("musubi_servers", { version });
    add("musubi_servers_by_arch", { arch: report.arch });
    add("musubi_servers_by_people", { people: report.people });
    add("musubi_servers_by_calendars", { calendars: report.calendars });
    add("musubi_servers_by_events", { events: report.events });
    for (const provider of report.providers) add("musubi_servers_by_provider", { provider });
    for (const feature of report.features) add("musubi_servers_by_feature", { feature });
    for (const [code, count] of Object.entries(report.errors)) add("musubi_servers_by_error", { code, count, version });
  }
  return [...totals.values()];
}

/**
 * Sends the totals as gauges stamped with the day they describe. The envelope
 * is written here and not by the Sentry SDK, which would add the host's name.
 * The same day gives the same bytes, which Rustrak stores only once, so a day
 * may be sent again after a failure or a crash.
 */
export async function sendTotals(dsn: string, dayStart: number, totals: readonly Total[]): Promise<void> {
  const { origin, pathname, username } = new URL(dsn);
  const [, prefix, project] = /^(.*)\/(\d+)$/.exec(pathname)!;
  const traceId = createHash("sha256").update(`musubi-telemetry ${dayStart}`).digest("hex").slice(0, 32);
  for (let first = 0; first < totals.length; first += SAMPLES_PER_ENVELOPE) {
    const items = totals.slice(first, first + SAMPLES_PER_ENVELOPE).map(({ name, value, attributes }) => ({
      timestamp: dayStart / 1000 + 12 * 60 * 60, trace_id: traceId, name, type: "gauge", value,
      attributes: Object.fromEntries(Object.entries(attributes).map(([key, text]) => [key, { type: "string", value: text }])),
    }));
    const response = await fetch(`${origin}${prefix}/api/${project}/envelope/`, {
      method: "POST",
      headers: { "content-type": "application/x-sentry-envelope", "user-agent": "musubi-telemetry-receiver",
        "x-sentry-auth": `Sentry sentry_version=7, sentry_client=musubi-telemetry-receiver/1, sentry_key=${username}` },
      body: [{},
        { type: "trace_metric", item_count: items.length, content_type: "application/vnd.sentry.items.trace-metric+json" }, { items }]
        .map(part => JSON.stringify(part)).join("\n"),
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    await response.body?.cancel();
    if (!response.ok) throw new Error(`Rustrak answered ${response.status}`);
  }
}
