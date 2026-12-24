import { AsyncLocalStorage } from "node:async_hooks";
import type { NextFunction, Request, Response } from "express";
import { observeAddressProof, observeSessionEnd } from "@musubi/auth";
import { updateFederatedStreams } from "./federation_stream";
import { recheckStreams } from "./handlers/stream";

const requests = new AsyncLocalStorage<{ answered: boolean; userIDs: Set<string> }>();

/** Ends what this process holds open for a user as soon as it learns that a session of theirs ended. */
export function observeSessionEnds() {
  observeSessionEnd(endStreams);
  observeAddressProof((userID) => {
    updateFederatedStreams(userID);
    endStreams(userID);
  });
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
