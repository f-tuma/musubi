import { auth } from "@musubi/auth";
import { getUserByTokenHash } from "@musubi/db";
import { UnauthorizedError } from "@musubi/types";
import { isAPIError } from "better-auth/api";
import type { NextFunction, Request, Response } from "express";
import { bearerMemberToken, hashMemberToken } from "../federation_tokens";
import { logger } from "@musubi/config";
import { requireClientVersion } from "./require_client_version";
import { requireExpectedUser } from "./require_expected_user";

/** What every authenticated request must meet, whichever way it signed in. */
function admit(req: Request, res: Response, next: NextFunction) {
  requireExpectedUser(req, res, () => requireClientVersion(req, res, next));
}

/** Whom the request's credential stands for now; null when it stands for nobody. */
async function identify(req: Request, query?: { disableRefresh: true }) {
  const session = await auth.api.getSession({
    headers: new Headers(req.headers as Record<string, string>),
    query,
  });
  if (session) return { user: session.user, sessionID: session.session.id };

  // Federation fallback: external (shadow) members authenticate with a member
  // token issued on invite accept — not a Better Auth session. Authentication
  // only; every route still authorizes via calendar_members/assertCan.
  const bearer = bearerMemberToken(req.headers.authorization);
  const user = bearer && await getUserByTokenHash(hashMemberToken(bearer));
  return user ? { user } : null;
}

export async function requireAuth(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  const caller = await identify(req);
  if (!caller) throw new UnauthorizedError("Unauthorized");
  req.user = caller.user;
  req.sessionID = caller.sessionID;
  logger.addContext({ userId: caller.user.id });
  return admit(req, res, next);
}

/**
 * Whether an answered request that is still open may stay open: its credential
 * stands for the same user as when it arrived. Asking does not prolong a
 * session. Throws when that cannot be found out.
 */
export async function isStillSignedIn(req: Request) {
  try {
    return (await identify(req, { disableRefresh: true }))?.user.id === req.user!.id;
  } catch (error) {
    // Refused, as opposed to not answered.
    if (isAPIError(error) && error.statusCode < 500) return false;
    throw error;
  }
}
