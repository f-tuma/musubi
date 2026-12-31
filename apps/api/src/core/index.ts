import { config, logger } from "@musubi/config";
import { nonOverlapping } from "../scheduling";
import { stopSignal } from "../shutdown";
import { startCoreFeeds } from "./feed";
import { checkCoreHealth } from "./health";
import { deleteReleasedTenants } from "./tenants";

/**
 * musubi-syncd beside the app: it holds what people have at their providers,
 * one tenant per person. Own calendars and sharing stay in this database.
 * Without `SYNCD_URL` nothing here runs, asks or stores anything.
 */
export { CoreError } from "./client";
export { registerCoreFeedConsumer, type CoreChange, type CoreFeedConsumer, type CoreFeedWrites } from "./feed";
export { coreState } from "./health";
export { endCoreTenant, ensureCoreTenant, findCoreTenant, type CoreTenant } from "./tenants";

const HEALTH_EVERY_MS = 30_000;
const DELETIONS_EVERY_MS = 60 * 60 * 1000;

/** Watches the core, finishes deletions it has missed and follows its changes. */
export function startCore() {
  if (!config.core) return;
  logger.info("core.enabled");
  let deletionsAt = 0;
  const finishDeletions = nonOverlapping(() => deleteReleasedTenants(stopSignal), () => undefined);
  const check = nonOverlapping(async () => {
    const state = await checkCoreHealth();
    if (state !== "ready") deletionsAt = 0; // at once when it is back
    else if (Date.now() >= deletionsAt) {
      deletionsAt = Date.now() + DELETIONS_EVERY_MS;
      finishDeletions().catch((error: unknown) => logger.error("core.deletions_failed", { error }));
    }
  }, () => undefined);
  void check();
  setInterval(() => void check(), HEALTH_EVERY_MS);
  startCoreFeeds(stopSignal).catch((error: unknown) => logger.error("core.feeds_failed", { error }));
}
