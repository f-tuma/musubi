import { setTimeout as pause } from "node:timers/promises";
import { getMusubiAccounts } from "@musubi/db";
import { logger } from "@musubi/config";
import { CLIENT_VERSION_HEADER, PRODUCT_VERSION } from "@musubi/types";
import { peerTooOld } from "./federation_peer";
import { assertPublicOrigin, canonicalHttpOrigin, federationFetch } from "./federation_origin";
import { connectionMemberToken } from "./federation_connections";

// Federated realtime fan-in (ADR-005 phase 2).
//
// Clients hold ONE stream — to their own server. When a user is connected, this
// server subscribes to each of their federated servers and re-emits what arrives
// into its own hub as `federated_sync`. So live updates from another Musubi
// server reach every client without any of them holding a member token, and
// without one SSE connection per server per tab.

const LOOKUP_RETRY_MS = 5_000;
const SHORTEST_PAUSE_MS = 2_000;
const LONGEST_PAUSE_MS = 300_000;
/** A stream that was open this long ends a row of failures. */
const STABLE_MS = 60_000;
/** The streams of one user open together after a restart; one read serves all that open in this time. */
const READ_GATHER_MS = 2_000;
/** A server that comes back is read by all its users; they spread over this time. */
const READ_SPREAD_MS = 3_000;

type Connection = Awaited<ReturnType<typeof getMusubiAccounts>>[number];
type Emit = (userID: string, type: string, payload: Record<string, unknown>) => void;
type Stream = {
  abort: AbortController;
  /** Drops in a row, each without a stable time before it. */
  failures: number;
  /** Between two connects. */
  paused: boolean;
};
type Subscription = {
  emit: Emit;
  /** The last lookup of the user's connections. The next one starts after it. */
  lookup: Promise<void>;
  /** The open streams by connection ID. */
  streams: Map<string, Stream>;
  /** The read that waits, and the servers it is for. */
  read?: { origins: Set<string>; timer: NodeJS.Timeout };
  /** Aborted when the last client leaves. */
  stopped: AbortController;
};

/** The users with a client online. */
const subscriptions = new Map<string, Subscription>();

/**
 * Split a buffer into complete SSE frames.
 *
 * Returns the parsed `data:` payloads plus whatever partial frame is left over,
 * because a chunk boundary can land mid-frame.
 */
export function parseSseFrames(buffer: string): {
  payloads: string[];
  rest: string;
} {
  const parts = buffer.split("\n\n");
  // The final piece is either an incomplete frame or "".
  const rest = parts.pop() ?? "";
  const payloads: string[] = [];

  for (const frame of parts) {
    const data = frame
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .join("\n");
    // Comment-only frames (keepalives) carry no data.
    if (data) payloads.push(data);
  }

  return { payloads, rest };
}

/**
 * The failures in a row after a stream dropped that was open for `openMs`, and
 * the pause before it opens again: at least 2 s, twice as long after each
 * failure more, never over 5 min. `random` (0 to 1) spreads the users of a
 * server that dropped them together.
 */
export function afterDrop(failures: number, openMs: number, random: number) {
  const inARow = openMs >= STABLE_MS ? 1 : failures + 1;
  return { failures: inARow, pauseMs: Math.min(SHORTEST_PAUSE_MS * 2 ** (inARow - 1), LONGEST_PAUSE_MS / 2) * (1 + random) };
}

/**
 * What a server sent before a stream to it was open is lost: there is no log to
 * replay. So the user's clients read once after it opens. A read that still
 * waits runs later than this, so it covers this server as well.
 */
function readAgain(userID: string, subscription: Subscription, origin: string) {
  if (subscription.read) return void subscription.read.origins.add(origin);
  const origins = new Set([origin]);
  const timer = setTimeout(() => {
    subscription.read = undefined;
    // Without a server named, the message is about all of them.
    const about = origins.size === 1 ? { server: [...origins][0] } : {};
    subscription.emit(userID, "federated_sync", { ...about, upstreamType: "connected" });
  }, READ_GATHER_MS + Math.random() * READ_SPREAD_MS);
  subscription.read = { origins, timer };
}

/** The server is no longer connected, so nothing waits to be read from it. */
function forgetRead(subscription: Subscription, origin: string) {
  const { read } = subscription;
  if (!read?.origins.delete(origin) || read.origins.size) return;
  clearTimeout(read.timer);
  subscription.read = undefined;
}

async function streamOne(userID: string, stored: Connection, stream: Stream, subscription: Subscription) {
  const origin = canonicalHttpOrigin(stored.server);
  if (!origin) return;

  const { abort } = stream;
  let connection: Connection | undefined = stored;
  abort.signal.addEventListener("abort", () => forgetRead(subscription, origin), { once: true });

  while (!abort.signal.aborted) {
    let openedAt: number | undefined;
    try {
      // The token may have been replaced since the last connect.
      connection ??= (await getMusubiAccounts(userID)).find(({ id }) => id === stored.id);
      if (!connection) return;
      await assertPublicOrigin(origin);
      const incompatible = await peerTooOld(origin);
      if (incompatible) throw new Error(incompatible);
      const response = await federationFetch(`${origin}/api/stream`, {
        headers: {
          accept: "text/event-stream",
          [CLIENT_VERSION_HEADER]: PRODUCT_VERSION,
          authorization: `Bearer ${await connectionMemberToken(userID, connection, origin)}`,
        },
        redirect: "manual",
        signal: abort.signal,
      });
      if (!response.ok || !response.body) {
        throw new Error(`stream responded ${response.status}`);
      }

      if (abort.signal.aborted) return;
      openedAt = performance.now();
      readAgain(userID, subscription, origin);

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      while (!abort.signal.aborted) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const { payloads, rest } = parseSseFrames(buffer);
        buffer = rest;

        for (const payload of payloads) {
          let parsed: { type?: string };
          try {
            parsed = JSON.parse(payload) as { type?: string };
          } catch {
            continue;
          }
          // The upstream payload isn't forwarded: a client can't merge another
          // server's rows anyway, it just refetches that server's snapshot.
          subscription.emit(userID, "federated_sync", {
            server: origin,
            upstreamType: parsed.type ?? "unknown",
          });
        }
      }
    } catch (error) {
      if (abort.signal.aborted) return;
      logger.warn("federation.stream.dropped", {
        connectionId: stored.id,
        error: error instanceof Error ? error.message : String(error),
        server: origin,
      });
    }

    if (abort.signal.aborted) return;
    connection = undefined;
    const dropped = afterDrop(stream.failures, openedAt === undefined ? 0 : performance.now() - openedAt, Math.random());
    stream.failures = dropped.failures;
    stream.paused = true;
    try {
      await pause(dropped.pauseMs, undefined, { signal: abort.signal });
    } catch {
      return; // Only an abort ends the pause early.
    }
    stream.paused = false;
  }
}

/** Open the streams that the user's connections ask for, and close the others. */
async function matchStreams(userID: string, subscription: Subscription) {
  while (subscriptions.get(userID) === subscription) {
    let connections: Connection[];
    try {
      connections = await getMusubiAccounts(userID);
    } catch (error) {
      logger.warn("federation.stream.lookup_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      try {
        await pause(LOOKUP_RETRY_MS, undefined, { ref: false, signal: subscription.stopped.signal });
      } catch {
        return; // Only an abort ends the pause early.
      }
      continue;
    }
    // The last client left while the connections were loading.
    if (subscriptions.get(userID) !== subscription) return;

    const { streams } = subscription;
    const wanted = new Set(connections.map(({ id }) => id));
    for (const [id, stream] of streams) {
      // The person has just connected a server. One that pauses may be that one,
      // so it opens now, and one that is about to fail starts with short pauses.
      stream.failures = 0;
      if (wanted.has(id) && !stream.paused) continue;
      stream.abort.abort();
      streams.delete(id);
    }
    for (const connection of connections) {
      if (streams.has(connection.id)) continue;
      const stream: Stream = { abort: new AbortController(), failures: 0, paused: false };
      streams.set(connection.id, stream);
      void streamOne(userID, connection, stream, subscription).finally(() => {
        if (streams.get(connection.id) === stream) streams.delete(connection.id);
      });
    }
    return;
  }
}

/**
 * Subscribe to every federated server this user is connected to. Safe to call
 * repeatedly: it no-ops while subscriptions are already running.
 */
export function startFederatedStreams(userID: string, emit: Emit) {
  if (subscriptions.has(userID)) return;
  subscriptions.set(userID, { emit, lookup: Promise.resolve(), stopped: new AbortController(), streams: new Map() });
  updateFederatedStreams(userID);
}

/**
 * Call after a connection of the user is stored or deleted: a server they
 * connected gets its stream, one they disconnected loses it. Without a client
 * online there is nothing to do.
 */
export function updateFederatedStreams(userID: string) {
  const subscription = subscriptions.get(userID);
  if (!subscription) return;
  // One lookup at a time, so that an older answer never undoes a newer one.
  subscription.lookup = subscription.lookup.then(() => matchStreams(userID, subscription));
}

/** Drop every upstream stream for a user once their last client disconnects. */
export function stopFederatedStreams(userID: string) {
  const subscription = subscriptions.get(userID);
  subscription?.stopped.abort();
  for (const { abort } of subscription?.streams.values() ?? []) abort.abort();
  subscriptions.delete(userID);
}

export function federatedStreamStats() {
  let upstream = 0;
  for (const { streams } of subscriptions.values()) upstream += streams.size;
  return { upstream, users: subscriptions.size };
}
