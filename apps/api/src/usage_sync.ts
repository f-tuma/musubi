// Account sync runs of each UTC day for the usage statistics. No table records
// a run, so they are kept in memory, with the people behind them: a total has
// to know whether it stands for one person. Nothing but the totals leaves.
//
// This is the memory of one process. The API holds a database lock that refuses
// a second one (singleton.ts); without that lock, the runs of the process that
// does not publish would be missing while the day reads as complete.
import type { SyncRunOutcome } from "./sync/sync_outcome";
import { usageSeries } from "./usage_numbers";
import { DAY_MS, type UsageCount } from "./usage_day_queries";

type Runs = { value: number; people: Set<string> };
let since = Infinity;
const days = new Map<number, Map<string, Runs>>();

/** Starts over from this moment; before it, no run is kept. */
export function watchSyncRuns(from = Date.now()) {
  since = from;
  days.clear();
}

export function recordUsageSyncRun(userID: string, provider: string, outcome: SyncRunOutcome, now = Date.now()) {
  if (now < since) return;
  const day = Math.floor(now / DAY_MS) * DAY_MS;
  const runs = days.get(day) ?? new Map<string, Runs>();
  days.set(day, runs);
  const entry = runs.get(`${provider} ${outcome}`) ?? { value: 0, people: new Set() };
  runs.set(`${provider} ${outcome}`, entry);
  entry.value++;
  entry.people.add(userID);
}

/** The runs of the day that began then, or null when this process did not see all of it. Forgets that day and older ones. */
export function takeSyncRuns(day: number): UsageCount[] | null {
  const runs = days.get(day);
  for (const kept of days.keys()) if (kept <= day) days.delete(kept);
  if (since > day) return null;
  return usageSeries("musubi_usage_sync_runs").map((labels) => {
    const entry = runs?.get(`${labels.provider} ${labels.outcome}`);
    return { name: "musubi_usage_sync_runs", labels, value: entry?.value ?? 0, people: entry?.people.size ?? 0 };
  });
}
