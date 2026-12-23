import { AsyncLocalStorage } from "node:async_hooks";
import type { NextFunction, Request, Response } from "express";
import { logger } from "@musubi/config";
import { observeAddressProof, observeSessionEnd, type SessionEnd } from "@musubi/auth";
import { deletePushSubscriptionsOfSession, deletePushSubscriptionsWithoutSession } from "@musubi/db";
import { updateFederatedStreams } from "./federation_stream";
import { recheckStreams } from "./handlers/stream";

const requests = new AsyncLocalStorage<{ answered: boolean; userIDs: Set<string> }>();

/**
 * Ends what this server holds for a session as soon as it learns that it ended.
 * The proof of an address deletes the push subscriptions itself.
 */
export function observeSessionEnds() {
  observeSessionEnd(async (end) => {
    endStreams(end.userID);
    await endPush(end);
  });
  observeAddressProof((userID) => {
    updateFederatedStreams(userID);
    endStreams(userID);
  });
}

/**
 * A browser that is still signed in registers again when it next loads. An
 * expired session keeps its reminders: whoever relies on them alone has not
 * opened Musubi for a while and would not notice that they stopped.
 */
async function endPush(end: SessionEnd) {
  try {
    if (end.kind === "ended") await deletePushSubscriptionsOfSession(end.userID, end.sessionID);
    if (end.kind === "everywhere") await deletePushSubscriptionsWithoutSession(end.userID);
  } catch (error) {
    // The session has ended already, so the request goes on.
    logger.error("push.end_with_session_failed", { userID: end.userID, error });
  }
}

/** Goes before every route that can end a session, for `endStreams` below. */
export function middlewareSessionEnds(_req: Request, res: Response, next: NextFunction) {
  const request = { answered: false, userIDs: new Set<string>() };
  res.once("close", () => {
    request.answered = true;
    for (const userID of request.userIDs) void recheckStreams(userID);
  });
  requests.run(request, next);
}

/**
 * Ends the streams of the user whose session is gone. A request that ends a
 * session can also start a new one for the same browser, and a client signs out
 * when its stream ends and it holds no valid session. So the streams end once
 * the request is answered and the browser has the new session.
 */
function endStreams(userID: string) {
  const request = requests.getStore();
  if (request && !request.answered) request.userIDs.add(userID);
  else void recheckStreams(userID);
}
