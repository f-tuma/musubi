import { logger } from "@musubi/config";
import { finishMemberConversions } from "@musubi/db";
import { unlessStopping } from "./scheduling";

const RETRY_AFTER_MS = 10 * 60_000;

/**
 * Finishes the accounts an upgrade made local while the server serves everybody
 * else. Whatever fails is logged as an error and tried again until none is left;
 * `musubi_accounts_awaiting_conversion` counts them meanwhile. The next run is set
 * only after this one, so runs never overlap.
 */
export async function runMemberConversions(retryAfterMs = RETRY_AFTER_MS) {
  let complete = false;
  await unlessStopping(async () => {
    try {
      const { finished, failed } = await finishMemberConversions((userId, error) =>
        logger.error("auth.member_conversion.failed", { userId, error }));
      if (finished || failed) logger.info("auth.member_conversion.completed", { finished, failed });
      complete = failed === 0;
    } catch (error) {
      logger.error("auth.member_conversion.unavailable", { error });
    }
  });
  if (!complete) setTimeout(() => void runMemberConversions(retryAfterMs), retryAfterMs);
}
