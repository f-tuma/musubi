import { appleNativeClient } from "@musubi/auth";
import { logger } from "@musubi/config";
import { getProviderGrantRows, storeOAuthRefreshToken } from "@musubi/db";
import { BadRequestError } from "@musubi/types";
import type { Request, Response } from "express";
import { z } from "zod";
import { encryptToken } from "../tokenCrypto";

/**
 * The native Sign in with Apple leaves the server with an identity token only,
 * and Apple revokes nothing for an identity token. The app therefore hands
 * over the authorization code it received beside it; this exchanges the code
 * for a refresh token and keeps it, encrypted like every other provider
 * token, so that deleting the account can end the grant at Apple.
 *
 * Apple's rules for the exchange (Generate and validate tokens): `client_id`
 * is the app's bundle id, the client secret is a JWT whose `sub` is that same
 * id, and the code "is single-use only and valid for five minutes".
 *
 * Signing in never depends on this. The app calls it after the session
 * exists and ignores the answer; every failure here is an answer of
 * `{ stored: false }`, not an error. An app that never calls it keeps
 * working, and its account simply has nothing to revoke later.
 *
 * Neither the code nor any token is logged or returned.
 */

const APPLE_TOKEN_URL = "https://appleid.apple.com/auth/token";
const EXCHANGE_TIMEOUT_MS = 5_000;

const body = z.object({ code: z.string().min(1).max(4096) }).strict();

type ExchangeOutcome =
  | "stored"
  /** This server has no signing key or bundle id for Apple. */
  | "not_configured"
  /** The signed-in user has no Apple account row. */
  | "no_account"
  /** Apple could not be reached in time, or refused the code. */
  | "exchange_failed"
  /** Apple accepted the code but returned no refresh token. */
  | "no_refresh_token"
  /** The code belongs to an Apple account other than the user's own. */
  | "other_account";

/** The `sub` claim of a JWT that came straight from Apple's token endpoint over TLS. */
function subjectOf(idToken: unknown): string | undefined {
  if (typeof idToken !== "string") return undefined;
  try {
    const payload = JSON.parse(Buffer.from(idToken.split(".")[1] ?? "", "base64url").toString("utf8")) as {
      sub?: unknown;
    };
    return typeof payload.sub === "string" ? payload.sub : undefined;
  } catch {
    return undefined;
  }
}

async function exchange(userID: string, code: string): Promise<ExchangeOutcome> {
  const client = appleNativeClient();
  if (!client) return "not_configured";
  const rows = await getProviderGrantRows(userID, "apple");
  if (rows.length === 0) return "no_account";

  let answer: { id_token?: unknown; refresh_token?: unknown };
  try {
    const response = await fetch(APPLE_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: client.clientId,
        client_secret: client.clientSecret,
        code,
        grant_type: "authorization_code",
      }),
      signal: AbortSignal.timeout(EXCHANGE_TIMEOUT_MS),
    });
    if (!response.ok) return "exchange_failed";
    answer = (await response.json()) as typeof answer;
  } catch {
    // Unreachable, too slow or not JSON. The error is dropped: it may quote the request.
    return "exchange_failed";
  }
  if (typeof answer.refresh_token !== "string" || !answer.refresh_token) return "no_refresh_token";

  // The code proves an Apple account; it must be the one this user signed in with.
  const subject = subjectOf(answer.id_token);
  const row = rows.find((candidate) => candidate.accountID === subject);
  if (!row) return "other_account";

  await storeOAuthRefreshToken(row.id, await encryptToken(answer.refresh_token));
  return "stored";
}

export async function handlerStoreAppleAuthorization(req: Request, res: Response) {
  const parsed = body.safeParse(req.body);
  if (!parsed.success) throw new BadRequestError("code is required");
  let outcome: ExchangeOutcome;
  try {
    outcome = await exchange(req.user!.id, parsed.data.code);
  } catch {
    outcome = "exchange_failed";
  }
  logger.info("apple.authorization_code", { outcome });
  res.status(200).json({ stored: outcome === "stored" });
}
