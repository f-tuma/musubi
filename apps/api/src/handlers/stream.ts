import type { Request, Response } from "express";
import { logger } from "@musubi/config";
import {
  federatedStreamStats,
  startFederatedStreams,
  stopFederatedStreams,
} from "../federation_stream";
import { isStillSignedIn } from "../middleware/require_auth";
import { exitWithoutWaitingFor, isStopping, refuseBecauseStopping } from "../shutdown";

// A Set per user — one user can stream from several devices at once, and a
// single-Response map would let a new connection silently evict the old one.
// Each comes with the check that ends it when its session has ended.
type Stream = { check: () => Promise<void>; close: () => void };
const clients = new Map<string, Map<Response, Stream>>();
const HEARTBEAT_MS = 25_000;

export const handlerStream = createStreamHandler();

export function createStreamHandler(isSignedIn = isStillSignedIn) {
  return async (req: Request, res: Response) => openStream(req, res, isSignedIn);
}

function openStream(req: Request, res: Response, isSignedIn: typeof isStillSignedIn) {
  // Authentication is asynchronous; the socket may already be gone by the time
  // Express reaches this handler.
  if (req.aborted || res.destroyed || res.writableEnded) return;
  if (isStopping()) return refuseBecauseStopping(res);
  exitWithoutWaitingFor(res);

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders();
  res.write("retry: 3000\n\n");

  const userID = req.user!.id;
  const first = !clients.has(userID);
  const connections = clients.get(userID) ?? new Map<Response, Stream>();
  clients.set(userID, connections);
  connections.set(res, { check, close });

  // Federated servers are subscribed once per user, not per client: their events
  // are re-emitted into this hub (ADR-005). External (shadow) members never own
  // federated connections, so they need no fan-in.
  if (first && !(req.user as { isExternal?: boolean }).isExternal) {
    startFederatedStreams(userID, emitToUser);
  }

  // A slow database gets one question per stream, not one more with every ping.
  // A session known to have ended asks regardless: an answer still on its way
  // may be from before that.
  let asking = false;
  const heartbeat = setInterval(() => {
    if (!res.destroyed && !res.writableEnded) res.write(": ping\n\n");
    if (asking) return;
    asking = true;
    void check().finally(() => { asking = false; });
  }, HEARTBEAT_MS);

  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    connections.delete(res);
    if (connections.size === 0) {
      clients.delete(userID);
      stopFederatedStreams(userID);
    }
    if (!res.writableEnded) res.end();
  }
  req.on("aborted", close);
  res.on("close", close);

  async function check() {
    try {
      if (!(await isSignedIn(req))) close();
    } catch (error) {
      // Unknown is not ended: the next ping asks again.
      logger.warn("stream.session_check_failed", { error, userID });
    }
  }
}

/** Ends those of the user's streams whose session has ended, without waiting for their next ping. */
export async function recheckStreams(userID: string) {
  await Promise.all([...clients.get(userID)?.values() ?? []].map(({ check }) => check()));
}

/** Ends every stream. Clients open a new one by themselves and then read everything again. */
export function endStreams() {
  for (const streams of [...clients.values()]) for (const { close } of [...streams.values()]) close();
}

// Adapter: the fan-in emits to a single user, the hub takes a member list.
function emitToUser(
  userID: string,
  type: string,
  payload: Record<string, unknown>,
) {
  notifyCalendarMembers([userID], type, payload);
}

// Snapshot for /metrics: total open connections and how many distinct users
// hold them (a user can stream from several devices at once).
export function sseStats() {
  let connections = 0;
  for (const streams of clients.values()) connections += streams.size;
  const federated = federatedStreamStats();
  return {
    users: clients.size,
    connections,
    // Outbound streams this server holds to federated origins.
    federatedUpstream: federated.upstream,
  };
}

/** Everyone who holds at least one stream now. */
export function connectedUserIDs() {
  return [...clients.keys()];
}

export function notifyCalendarMembers(memberIDs: string[], type: string, payload: Record<string, any>) {
  for (const memberID of memberIDs) {
    for (const res of clients.get(memberID)?.keys() ?? []) {
      res.write(`data: ${JSON.stringify({ type, payload })}\n\n`);
    }
  }
}
