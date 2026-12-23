import { EXPECTED_USER_HEADER, SESSION_USER_CHANGED_CODE } from "@musubi/types";
import type { NextFunction, Request, Response } from "express";

/** Optional precondition, never authentication: a browser shares one session
 * between its tabs, so a change made as one person could arrive under the
 * session of another. A client that names the person is refused before any
 * handler runs. Without the header nothing changes. The answer does not say
 * whose session it is.
 */
export function requireExpectedUser(req: Request, res: Response, next: NextFunction) {
  const expected = req.get(EXPECTED_USER_HEADER);
  if (expected === undefined || expected === req.user!.id) return next();
  return res.status(412).json({
    error: "You are signed in to another account. No changes were saved.",
    code: SESSION_USER_CHANGED_CODE,
    localCommitted: false,
    requestId: req.requestId,
  });
}
