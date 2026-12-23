import { auth } from "@musubi/auth";
import { getUserByTokenHash } from "@musubi/db";
import { UnauthorizedError } from "@musubi/types";
import type { NextFunction, Request, Response } from "express";
import { bearerMemberToken, hashMemberToken } from "../federation_tokens";
import { logger } from "@musubi/config";
import { requireClientVersion } from "./require_client_version";
import { requireExpectedUser } from "./require_expected_user";

/** What every authenticated request must meet, whichever way it signed in. */
function admit(req: Request, res: Response, next: NextFunction) {
  requireExpectedUser(req, res, () => requireClientVersion(req, res, next));
}

export async function requireAuth(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  const session = await auth.api.getSession({
    headers: new Headers(req.headers as Record<string, string>),
  });
  if (session) {
    req.user = session.user;
    logger.addContext({ userId: session.user.id });
    return admit(req, res, next);
  }

  // Federation fallback: external (shadow) members authenticate with a member
  // token issued on invite accept — not a Better Auth session. Authentication
  // only; every route still authorizes via calendar_members/assertCan.
  const bearer = bearerMemberToken(req.headers.authorization);
  if (bearer) {
    const external = await getUserByTokenHash(hashMemberToken(bearer));
    if (external) {
      req.user = external;
      logger.addContext({ userId: external.id });
      return admit(req, res, next);
    }
  }

  throw new UnauthorizedError("Unauthorized");
}
