import { setTimeout as delay } from "node:timers/promises";
import { logger } from "@musubi/config";
import { getCoreTenant, listCoreTenantOwners, moveCoreFeed, type DbTransaction } from "@musubi/db";
import { answerOf, asCoreError, CoreError } from "./client";
import { findCoreTenant, tenantEvents, type CoreTenant } from "./tenants";

/** One entry of the core's journal. It names what changed; the content is read separately. */
export type CoreChange = {
  seq: number;
  /** `entity`, `placement` or `collection`; the core may add more. */
  target: { type: string; id: string };
  op: string;
};

/** What a consumer has made of the changes. */
export interface CoreFeedWrites {
  /**
   * Runs in the transaction that also moves the place in the feed: either both
   * are kept or neither, so a change is saved exactly once. It must not call
   * the core.
   */
  save(tx: DbTransaction): Promise<void>;
  /**
   * Runs after the commit, to tell the clients. Its failure is logged and
   * repeats nothing, and a stop of the server right after the commit skips it.
   */
  saved?(): Promise<void>;
}

/**
 * What a part of the app does with the changes in the core. Registered before
 * the server starts; without any, no feed is read.
 */
export interface CoreFeedConsumer {
  /**
   * Reads from the core what the changes call for and returns the writes. With
   * `everything` the place in the feed is unknown, so the whole tenant is to be
   * read and compared. A failure here or in `save` repeats the same changes
   * later; the feed does not go past them.
   */
  take(
    tenant: CoreTenant,
    news: { changes: CoreChange[] } | "everything",
    signal: AbortSignal,
  ): Promise<CoreFeedWrites>;
}

const PAGE = 500;
const FIRST_WAIT_MS = 1_000;
const LONGEST_WAIT_MS = 60_000;

const consumers: CoreFeedConsumer[] = [];
export function registerCoreFeedConsumer(consumer: CoreFeedConsumer) { consumers.push(consumer); }

/** The tenant is not the person's any more, or another reader moved its place. */
class PlaceLost extends Error {}

/**
 * Follows the change feed of every person with a tenant, new ones included,
 * until `signal` aborts. Each waits on the core's stream, so nothing is polled.
 */
export async function startCoreFeeds(signal: AbortSignal): Promise<void> {
  if (!consumers.length) return;
  const followed = new Map<string, AbortController>();
  const start = (userID: string) => {
    if (signal.aborted || followed.has(userID)) return;
    const ended = new AbortController();
    followed.set(userID, ended);
    void followFeed(userID, AbortSignal.any([signal, ended.signal])).finally(() => {
      if (followed.get(userID) === ended) followed.delete(userID);
    });
  };
  const stop = (userID: string) => {
    followed.get(userID)?.abort();
    followed.delete(userID);
  };
  tenantEvents.on("ready", start).on("ended", stop);
  signal.addEventListener("abort", () => { tenantEvents.off("ready", start).off("ended", stop); }, { once: true });
  for (const userID of await listCoreTenantOwners()) start(userID);
}

/** Returns when the person has no tenant any more or `signal` aborts. Never throws. */
async function followFeed(userID: string, signal: AbortSignal): Promise<void> {
  let wait = FIRST_WAIT_MS;
  let reported: string | undefined;
  while (!signal.aborted) {
    try {
      const tenant = await findCoreTenant(userID);
      if (!tenant) return;
      await followOnce(tenant, signal);
      wait = FIRST_WAIT_MS;
      reported = undefined;
    } catch (thrown) {
      if (signal.aborted) return;
      const error = asCoreError(thrown);
      const code = error instanceof CoreError ? error.code : error instanceof Error ? `${error.name}: ${error.message}` : "unknown";
      // Said once until it changes; the health check reports a core that is away.
      if (code !== reported) logger.warn("core.feed_interrupted", { userID, error });
      reported = code;
    }
    // Spread out, so that people do not all return at once after a restart.
    await delay(wait * (0.5 + Math.random() / 2), undefined, { signal }).catch(() => undefined);
    wait = Math.min(wait * 2, LONGEST_WAIT_MS);
  }
}

/** One connection to the stream: takes over what is new at each commit until it ends. */
async function followOnce(tenant: CoreTenant, signal: AbortSignal): Promise<void> {
  const row = await getCoreTenant(tenant.userID);
  if (!row) return;
  let place = row.feedCursor;
  const move = async (news: { changes: CoreChange[] } | "everything", to: number) => {
    const writes = await Promise.all(consumers.map((consumer) => consumer.take(tenant, news, signal)));
    signal.throwIfAborted();
    const moved = await moveCoreFeed({ tenantID: tenant.id, userID: tenant.userID, from: place, to }, async (tx) => {
      for (const write of writes) await write.save(tx);
    });
    if (!moved) throw new PlaceLost("The place in the change feed was moved or the tenant ended.");
    place = to;
    for (const write of writes) {
      try {
        await write.saved?.();
      } catch (error) {
        logger.error("core.feed_saved_failed", { userID: tenant.userID, error });
      }
    }
  };
  try {
    // Without a place the stream begins with the head of now: what changes
    // during the full read comes after it.
    for await (const { cursor: head } of tenant.client.stream(place === null ? {} : { query: { since: place } }, signal)) {
      if (place === null) { await move("everything", head); continue; }
      while (place < head) {
        const page = await answerOf(tenant.client.GET("/v1/changes", { params: { query: { since: place, limit: PAGE } }, signal }));
        const changes = readChanges(page.changes);
        if (!changes.length || typeof page.next !== "number" || page.next <= place) {
          throw new CoreError("bad_answer", "the change feed ends before its head");
        }
        await move({ changes }, page.next);
      }
    }
  } catch (thrown) {
    const error = asCoreError(thrown);
    // 410: the journal does not reach back to the place, or it is another
    // journal (a core restored from a backup). Only a full read helps.
    if (!(error instanceof CoreError && error.status === 410)) throw error;
    logger.info("core.feed_full_read", { userID: tenant.userID, reason: error.code });
    await moveCoreFeed({ tenantID: tenant.id, userID: tenant.userID, from: place, to: null });
  }
}

/** The contract types an entry only as an object. */
function readChanges(entries: Record<string, unknown>[] | undefined): CoreChange[] {
  return (entries ?? []).map((entry) => {
    const { seq, op, target } = entry as Partial<CoreChange>;
    if (typeof seq !== "number" || typeof op !== "string" || typeof target?.type !== "string" || typeof target.id !== "string") {
      throw new CoreError("bad_answer", "an entry of the change feed that cannot be read");
    }
    return { seq, op, target: { type: target.type, id: target.id } };
  });
}
