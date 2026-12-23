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

const RECONNECT_DELAY_MS = 5_000;
/** A server that comes back is read by all its users; they spread over this time. */
const READ_SPREAD_MS = 3_000;

type Connection = Awaited<ReturnType<typeof getMusubiAccounts>>[number];
type Emit = (userID: string, type: string, payload: Record<string, unknown>) => void;
type Subscription = {
  emit: Emit;
  /** The last lookup of the user's connections. The next one starts after it. */
  lookup: Promise<void>;
  /** The open streams by connection ID. */
  streams: Map<string, AbortController>;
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

async function streamOne(userID: string, stored: Connection, abort: AbortController, emit: Emit) {
  const origin = canonicalHttpOrigin(stored.server);
  if (!origin) return;

  let connection: Connection | undefined = stored;
  let readAgain: NodeJS.Timeout | undefined;
  abort.signal.addEventListener("abort", () => clearTimeout(readAgain), { once: true });

  while (!abort.signal.aborted) {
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

      // What the other server sent before this stream was open is lost: there is
      // no log to replay. A read that still waits runs after this connect as
      // well, so it is enough.
      readAgain ??= setTimeout(() => {
        readAgain = undefined;
        emit(userID, "federated_sync", { server: origin, upstreamType: "connected" });
      }, Math.random() * READ_SPREAD_MS);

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
          emit(userID, "federated_sync", {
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
    await new Promise((resolve) => setTimeout(resolve, RECONNECT_DELAY_MS));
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
      await new Promise((resolve) => setTimeout(resolve, RECONNECT_DELAY_MS));
      continue;
    }
    // The last client left while the connections were loading.
    if (subscriptions.get(userID) !== subscription) return;

    const { emit, streams } = subscription;
    const wanted = new Set(connections.map(({ id }) => id));
    for (const [id, abort] of streams) {
      if (wanted.has(id)) continue;
      abort.abort();
      streams.delete(id);
    }
    for (const connection of connections) {
      if (streams.has(connection.id)) continue;
      const abort = new AbortController();
      streams.set(connection.id, abort);
      void streamOne(userID, connection, abort, emit).finally(() => {
        if (streams.get(connection.id) === abort) streams.delete(connection.id);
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
  subscriptions.set(userID, { emit, lookup: Promise.resolve(), streams: new Map() });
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
  for (const abort of subscriptions.get(userID)?.streams.values() ?? []) abort.abort();
  subscriptions.delete(userID);
}

export function federatedStreamStats() {
  let upstream = 0;
  for (const { streams } of subscriptions.values()) upstream += streams.size;
  return { upstream, users: subscriptions.size };
}
