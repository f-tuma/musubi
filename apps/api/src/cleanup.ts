import {
  deleteExpiredInvites,
  deleteExpiredMemberTokens,
  deleteExpiredProviderCooldowns,
  deleteExpiredSessions,
  purgeDeletedEvents,
  purgeEventMutations,
  purgeFinishedRecords,
  removeDeletedContent,
  type UnreadableRow,
} from "@musubi/db";
import { logger } from "@musubi/config";

const KEPT_MS = 30 * 24 * 60 * 60 * 1000;

/** Periodic cleanup of expired rows (Postgres has no native row TTL). Every
 * step runs whatever happens to the others. A failed step or a row that cannot
 * be read is logged and fails the run at its end; the row stays as it is. */
export async function cleanupExpired(): Promise<void> {
  const startedAt = performance.now();
  const monthAgo = new Date(Date.now() - KEPT_MS);
  let failed = 0;
  const unreadable = new Map<string, UnreadableRow>();
  const report = (rows: UnreadableRow[]) => { for (const row of rows) unreadable.set(`${row.table} ${row.id}`, row); };
  const steps: Record<string, () => Promise<unknown>> = {
    deleteExpiredInvites: () => deleteExpiredInvites(),
    deleteExpiredMemberTokens: () => deleteExpiredMemberTokens(),
    deleteExpiredSessions: () => deleteExpiredSessions(),
    deleteExpiredProviderCooldowns: () => deleteExpiredProviderCooldowns(),
    purgeDeletedEvents: () => purgeDeletedEvents(monthAgo),
    purgeEventMutations: () => purgeEventMutations(monthAgo),
    purgeFinishedRecords: async () => report((await purgeFinishedRecords(monthAgo)).unreadable),
    removeDeletedContent: async () => report((await removeDeletedContent(monthAgo)).unreadable),
  };
  for (const [step, run] of Object.entries(steps)) {
    try { await run(); }
    catch (error) { failed++; logger.error("cleanup.step_failed", { step, error }); }
  }
  for (const { table, id, error } of unreadable.values()) logger.error("cleanup.row_unreadable", { table, id, error });
  const durationMs = Math.round((performance.now() - startedAt) * 10) / 10;
  if (failed || unreadable.size) {
    const error = new Error(`Cleanup left ${failed} steps and ${unreadable.size} unreadable rows undone.`);
    logger.error("cleanup.failed", { error, durationMs });
    throw error;
  }
  logger.debug("cleanup.completed", { durationMs });
}
