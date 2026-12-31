import { Gauge } from "prom-client";
import { config, logger } from "@musubi/config";
import { countCoreTenantsAwaitingDeletion } from "@musubi/db";
import { metricsRegistry } from "../metrics";
import { asCoreError, CoreError } from "./client";

export type CoreState = "ready" | "unavailable";

const HEALTH_LIMIT_MS = 5_000;
let state: CoreState | undefined;

/** The last known state of the core; undefined on a server without one. */
export const coreState = (): CoreState | undefined => (config.core ? state ?? "unavailable" : undefined);

/** Asks the core whether it is ready. The app goes on whatever the answer; a change is logged with its reason. */
export async function checkCoreHealth(): Promise<CoreState | undefined> {
  if (!config.core) return undefined;
  const before = state;
  try {
    const answer = await fetch(`${config.core.url}/v1/health`, { signal: AbortSignal.timeout(HEALTH_LIMIT_MS) });
    if (!answer.ok) {
      const body = await answer.json().catch(() => undefined) as { message?: unknown } | undefined;
      throw new CoreError(`http_${answer.status}`, typeof body?.message === "string" ? body.message : undefined, { status: answer.status });
    }
    await answer.body?.cancel();
    state = "ready";
    if (before !== state) logger.info("core.ready");
  } catch (error) {
    state = "unavailable";
    if (before !== state) logger.warn("core.unavailable", { error: asCoreError(error) });
  }
  return state;
}

if (config.core) {
  new Gauge({
    name: "musubi_core_up",
    help: "1 while the musubi-syncd node beside this server says it is ready, otherwise 0.",
    registers: [metricsRegistry],
    collect() { this.set(state === "ready" ? 1 : 0); },
  });
  new Gauge({
    name: "musubi_core_tenants_awaiting_deletion",
    help: "Tenants of deleted accounts whose deletion musubi-syncd has not confirmed. Repeated every hour.",
    registers: [metricsRegistry],
    async collect() {
      try {
        this.set(await countCoreTenantsAwaitingDeletion());
      } catch {
        // Unknown is not zero, and the other metrics are still to be read.
        this.set(NaN);
      }
    },
  });
}
