import { appleNativeClient } from "@musubi/auth";
import { logger } from "@musubi/config";
import { getProviderGrantRows, storeOAuthRefreshToken } from "@musubi/db";
import { BadRequestError } from "@musubi/types";
import type { Request, Response } from "express";
import { z } from "zod";
import { revokeAppleToken, tokenIssuerNote } from "../provider_access";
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
const APPLE_ISSUER = "https://appleid.apple.com";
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
  /** The code was for another Apple account or another app; its token was revoked at once. */
  | "other_account";

/** The claims of a JWT that came straight from Apple's token endpoint over TLS. */
function claimsOf(idToken: unknown): { aud?: unknown; iss?: unknown; sub?: unknown } {
  if (typeof idToken !== "string") return {};
  try {
    const claims: unknown = JSON.parse(Buffer.from(idToken.split(".")[1] ?? "", "base64url").toString("utf8"));
    return claims && typeof claims === "object" ? claims : {};
  } catch {
    return {};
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
  const refreshToken = answer.refresh_token;
  if (typeof refreshToken !== "string" || !refreshToken) return "no_refresh_token";

  // The code proves an Apple account. It must be the one this user signed in
  // with, issued by Apple to this app.
  const claims = claimsOf(answer.id_token);
  const row =
    claims.iss === APPLE_ISSUER && claims.aud === client.clientId
      ? rows.find((candidate) => candidate.accountID === claims.sub)
      : undefined;
  if (!row) {
    // Apple has issued a grant, and the code that could have fetched it again
    // is spent. Nobody will ever hold this token but this request, so it is
    // revoked here instead of being left alive at Apple.
    await revokeAppleToken(client, refreshToken, AbortSignal.timeout(EXCHANGE_TIMEOUT_MS)).catch(() => false);
    return "other_account";
  }

  await storeOAuthRefreshToken(row.id, await encryptToken(refreshToken), tokenIssuerNote(client.clientId, refreshToken));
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
