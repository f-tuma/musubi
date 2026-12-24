import { createHash } from "node:crypto";
import { appleRevocationClients, observeAccountDeletion, type AppleClient, type RemovedProviderAccount } from "@musubi/auth";
import { logger } from "@musubi/config";
import type { ProviderAccessOutcome } from "@musubi/types";
import { getCaldavAccountsByUser, getProviderGrantRows, providerAccountHasGrant, providerAccountLinked } from "@musubi/db";
import { withProviderRevokeBudgetScope } from "./sync/provider_budget";
import { observedProviderFetch } from "./sync/provider_http_metrics";
import { decryptToken } from "./tokenCrypto";

/**
 * Withdrawing Musubi's access at the providers when a person deletes their
 * account or disconnects a provider account.
 *
 * Guarantees:
 * - Deleting data never waits for a provider. `collectProviderGrants` reads
 *   and decrypts what is stored, which is one query; the caller then deletes;
 *   `withdrawProviderGrants` runs afterwards on the copies held in memory.
 * - Withdrawal is best effort and bounded: every provider call has
 *   `CALL_TIMEOUT_MS`, the calls run side by side, and the whole step returns
 *   within `TOTAL_TIMEOUT_MS`. At that limit open requests are aborted and no
 *   new one starts, so nothing is withdrawn later behind the person's back,
 *   except a request the provider had already received. It never throws.
 * - A provider account that is connected again before the provider is asked
 *   keeps its grant (`reconnected`).
 * - A grant that a row of another user on this server also uses is left
 *   alone and reported as `shared`: withdrawing it would cut that user off.
 * - No token reaches a log, a metric label, an error or the response. What
 *   is logged and returned is a provider name and an outcome, nothing that
 *   identifies a person or an account.
 *
 * What it cannot do:
 * - A crash after the deletion and before the provider answered leaves the
 *   grant at the provider. Musubi no longer holds a token for it, so it
 *   cannot use the grant, and cannot retry either; nothing is stored to
 *   retry with, on purpose. The person is not told in that case.
 * - A repeated confirmation finds the deletion link already used. The first
 *   request's answer is the only one that carries the outcomes.
 * - The same provider application on another server: a grant is per provider
 *   account and application, so if two servers share one Google application
 *   and one Google account, withdrawing here ends the access there as well.
 *   Musubi cannot see that; the deletion page says so beforehand.
 */

/**
 * - `withdrawn`: the provider confirmed that the access is gone.
 * - `already_invalid`: the provider said the token was already invalid;
 *   nothing was left to withdraw.
 * - `failed`: the provider could not be reached in time, or refused.
 * - `shared`: another user on this server uses the same provider account;
 *   left in place.
 * - `reconnected`: the same provider account was connected again before the
 *   provider was asked; left in place.
 * - `no_token`: nothing is stored that the provider accepts for withdrawal.
 * - `not_supported`: the provider offers an application no way to withdraw
 *   its own access.
 */
export type WithdrawalOutcome = ProviderAccessOutcome;

export type WithdrawalProvider = "google" | "apple" | "microsoft" | "caldav";
export type Withdrawal = { provider: WithdrawalProvider; outcome: WithdrawalOutcome };

/** One provider account's grant, with every token stored for it, most useful first. */
export type ProviderGrant = {
  provider: WithdrawalProvider;
  /** The provider's id of the account; never logged or returned. */
  accountID: string;
  tokens: string[];
  /** The provider client that issued `tokens[0]`, where a note on the row says so. */
  issuedTo?: string;
  shared: boolean;
};

const CALL_TIMEOUT_MS = 5_000;
const TOTAL_TIMEOUT_MS = 8_000;
const GOOGLE_REVOKE_URL = "https://oauth2.googleapis.com/revoke";
const APPLE_REVOKE_URL = "https://appleid.apple.com/auth/revoke";

const isWithdrawalProvider = (value: string): value is "google" | "apple" | "microsoft" =>
  value === "google" || value === "apple" || value === "microsoft";

/**
 * Everything needed to withdraw access later, read while the rows still exist.
 * `only` narrows it to one provider or one connected account, for a disconnect.
 */
export async function collectProviderGrants(
  userID: string,
  only?: { provider: string; accountID?: string },
): Promise<ProviderGrant[]> {
  const rows = await getProviderGrantRows(userID, only?.provider, only?.accountID);
  // Rows are not unique per provider account; one grant covers all of them.
  const grants = new Map<string, ProviderGrant & { accessTokens: string[] }>();
  for (const row of rows) {
    if (!isWithdrawalProvider(row.provider)) continue; // "credential" and anything unknown hold no grant
    const key = `${row.provider}\0${row.accountID}`;
    const grant: ProviderGrant & { accessTokens: string[] } = grants.get(key) ?? {
      provider: row.provider,
      accountID: row.accountID,
      tokens: [],
      accessTokens: [],
      shared: false,
    };
    const refreshToken = await decryptToken(row.refreshToken);
    const accessToken = await decryptToken(row.accessToken);
    if (refreshToken) {
      // The note counts only while it describes the token beside it.
      if (grant.tokens.length === 0) grant.issuedTo = tokenIssuer(row.refreshTokenIssuedTo, refreshToken);
      grant.tokens.push(refreshToken);
    }
    if (accessToken) grant.accessTokens.push(accessToken);
    grant.shared ||= row.usedByAnotherUser;
    grants.set(key, grant);
  }
  // A refresh token withdraws the whole grant; access tokens are the fallback.
  const collected: ProviderGrant[] = [...grants.values()].map(({ accessTokens, ...grant }) => ({
    ...grant,
    tokens: [...grant.tokens, ...accessTokens],
  }));
  if (!only || only.provider === "caldav") {
    const caldav = await getCaldavAccountsByUser(userID);
    const matching = only?.accountID ? caldav.filter((account) => account.id === only.accountID) : caldav;
    for (const account of matching) collected.push({ provider: "caldav", accountID: account.id, tokens: [], shared: false });
  }
  return collected;
}

/**
 * The note kept beside a refresh token this server obtained itself: the client
 * it was issued to and a digest of the token. Better Auth can replace the
 * token without knowing about the note, so the digest ties the two together.
 */
export function tokenIssuerNote(clientId: string, token: string) {
  return `${clientId}:${createHash("sha256").update(token).digest("hex")}`;
}

/** The client a note names, if the note is about this very token. */
function tokenIssuer(note: string | null, token: string) {
  const separator = note?.lastIndexOf(":") ?? -1;
  if (!note || separator < 1) return undefined;
  const clientId = note.slice(0, separator);
  return note === tokenIssuerNote(clientId, token) ? clientId : undefined;
}

/**
 * Asks Apple to revoke one token as one client. Resolves whether Apple
 * accepted the request; Apple documents no answer that says whether the token
 * was that client's.
 */
export async function revokeAppleToken(client: AppleClient, token: string, signal: AbortSignal) {
  const response = await fetch(APPLE_REVOKE_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: client.clientId, client_secret: client.clientSecret, token }),
    signal,
  });
  return response.ok;
}

/** Thrown inside a call that found the grant in use again; never leaves this module. */
class GrantInUseAgain extends Error {}

/**
 * Runs one call to a provider, the last thing before the grant is gone.
 *
 * Right before the request leaves, and after any wait for a place in the
 * provider budget, it checks twice: the step's deadline has not passed, and no
 * row holds a grant for this provider account again. The second covers a
 * person who disconnects and connects the same account straight away: the new
 * connection is the same grant at the provider, and withdrawing now would end
 * it. The request is aborted at the deadline. A request the provider has
 * already received may still take effect; nothing can undo that from here.
 */
async function guarded<T>(grant: ProviderGrant, deadline: AbortSignal, call: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const send = async () => {
    deadline.throwIfAborted();
    if (await providerAccountHasGrant(grant.provider, grant.accountID)) throw new GrantInUseAgain();
    deadline.throwIfAborted();
    return call(AbortSignal.any([deadline, AbortSignal.timeout(CALL_TIMEOUT_MS)]));
  };
  return grant.provider === "google" ? withProviderRevokeBudgetScope("google", send) : send();
}

async function withdrawGoogle(grant: ProviderGrant, deadline: AbortSignal): Promise<WithdrawalOutcome> {
  let first: WithdrawalOutcome | undefined;
  for (const token of grant.tokens) {
    let outcome: WithdrawalOutcome;
    try {
      const response = await guarded(grant, deadline, (signal) =>
        observedProviderFetch(GOOGLE_REVOKE_URL, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          // URLSearchParams encodes the token, whatever characters it holds.
          body: new URLSearchParams({ token }),
          signal,
        }),
      );
      if (response.ok) return "withdrawn";
      const answer = (await response.json().catch(() => null)) as { error?: unknown } | null;
      // Google answers 400 invalid_token for a token it no longer knows.
      outcome = response.status === 400 && answer?.error === "invalid_token" ? "already_invalid" : "failed";
    } catch (error) {
      if (error instanceof GrantInUseAgain) return "reconnected";
      // Unreachable, too slow or past the deadline. The error is not kept:
      // nothing in it is needed.
      outcome = "failed";
    }
    // The refresh token speaks for the grant. A stale one may still leave a
    // live access token worth withdrawing; an unreachable Google does not.
    first ??= outcome;
    if (outcome === "failed") break;
  }
  return first ?? "no_token";
}

async function withdrawApple(grant: ProviderGrant, deadline: AbortSignal): Promise<WithdrawalOutcome> {
  // A row holds a refresh token once the browser flow ran, or once the native
  // app handed over its authorization code (handlers/apple.ts). An older app
  // sends only an identity token, which Apple does not accept for revocation.
  const token = grant.tokens[0];
  if (!token) return "no_token";
  const configured = appleRevocationClients();
  // A token this server exchanged itself carries a note of its client, and
  // only that client is asked. A token Better Auth stored has none: Apple's
  // documentation does not say how it answers a client the token does not
  // belong to, so every client is asked, each whatever the one before said.
  const issuer = configured.find((client) => client.clientId === grant.issuedTo);
  const clients = issuer ? [issuer] : configured;
  let accepted = 0;
  for (const client of clients) {
    try {
      if (await guarded(grant, deadline, (signal) => revokeAppleToken(client, token, signal))) accepted++;
    } catch (error) {
      if (error instanceof GrantInUseAgain) return "reconnected";
      // Unreachable or too slow as this client; the next one is still asked.
    }
  }
  return accepted > 0 ? "withdrawn" : "failed";
}

async function withdrawOne(grant: ProviderGrant, deadline: AbortSignal): Promise<WithdrawalOutcome> {
  if (grant.provider === "microsoft" || grant.provider === "caldav") return "not_supported";
  if (grant.shared) return "shared";
  return grant.provider === "google" ? withdrawGoogle(grant, deadline) : withdrawApple(grant, deadline);
}

/**
 * Asks each provider to end Musubi's access. Resolves within
 * `TOTAL_TIMEOUT_MS` with one outcome per grant, in the order given. At that
 * limit every request still open is aborted and none is started afterwards;
 * such a grant counts as `failed`.
 */
export async function withdrawProviderGrants(
  grants: ProviderGrant[],
  reason: "account_deleted" | "disconnected" | "accounts_removed",
) {
  const deadline = AbortSignal.timeout(TOTAL_TIMEOUT_MS);
  // The wait for a place in the provider budget does not listen to the
  // deadline, so the answer is raced against it as well.
  const expired = new Promise<"expired">((resolve) => {
    deadline.addEventListener("abort", () => resolve("expired"), { once: true });
  });
  const results = await Promise.all(
    grants.map(async (grant): Promise<Withdrawal> => {
      const outcome = await Promise.race([withdrawOne(grant, deadline).catch(() => "failed" as const), expired]);
      return { provider: grant.provider, outcome: outcome === "expired" ? "failed" : outcome };
    }),
  );
  for (const { provider, outcome } of results) {
    logger.info("provider_access.withdrawal", { outcome, provider, reason });
  }
  return results;
}

const HELD_FOR_MS = 60_000;
const held = new Map<string, { grants: ProviderGrant[]; drop: NodeJS.Timeout }>();

/**
 * Covers the deletion Better Auth performs on its own route
 * (`/api/auth/delete-user/callback`), which does not pass through
 * `handlerConfirmDeleteUser`. Grants are read before it deletes and withdrawn
 * after; they are held in memory in between and dropped after a minute if the
 * deletion never completes. A failure to read them never stops the deletion.
 */
export function registerAccountDeletionWithdrawal() {
  observeAccountDeletion({
    async before(userID) {
      try {
        const grants = await collectProviderGrants(userID);
        held.get(userID)?.drop.close();
        const drop = setTimeout(() => held.delete(userID), HELD_FOR_MS);
        drop.unref();
        held.set(userID, { grants, drop });
      } catch (error) {
        logger.warn("provider_access.collect_failed", { reason: "account_deleted", error: errorName(error) });
      }
    },
    async after(userID) {
      const entry = held.get(userID);
      if (!entry) return;
      entry.drop.close();
      held.delete(userID);
      await withdrawProviderGrants(entry.grants, "account_deleted");
    },
    removed: withdrawRemovedProviderAccounts,
  });
}

/**
 * Starts the withdrawal for provider accounts that were deleted while their
 * user stays, and returns at once: the request that removed them goes on.
 */
export function withdrawRemovedProviderAccounts(accounts: RemovedProviderAccount[]) {
  const rows = accounts.filter(holdsGrant);
  if (!rows.length) return;
  // Nothing waits for this work and nothing stops the process for it, so a
  // restart can end it unseen. This record, written before the first step,
  // is then the one left without an outcome for each grant it counts.
  logger.info("provider_access.withdrawal_started", {
    reason: "accounts_removed",
    grants: new Set(rows.map(grantKey)).size,
    providers: [...new Set(rows.map((row) => row.providerId))].sort(),
  });
  // Not waited for: the request that removed the accounts goes on.
  void withdrawRemovedAccounts(rows);
}

/**
 * Provider accounts that were deleted while their user stays: the address
 * proof removes every one, and a link made across a proof is refused. The
 * rows are gone, so a grant is in use exactly when some row for the same
 * provider account still exists, which is then another user's.
 */
async function withdrawRemovedAccounts(accounts: RemovedGrantRow[]) {
  try {
    const grants = new Map<string, ProviderGrant>();
    for (const row of accounts) {
      const key = grantKey(row);
      const grant = grants.get(key) ?? {
        provider: row.providerId,
        accountID: row.accountId,
        tokens: [],
        shared: await providerAccountLinked(row.providerId, row.accountId),
      };
      // A refresh token first: it withdraws the whole grant.
      const refreshToken = await decryptToken(row.refreshToken);
      const accessToken = await decryptToken(row.accessToken);
      if (refreshToken) {
        grant.tokens.unshift(refreshToken);
        // The note speaks for `tokens[0]`, which is this token now.
        grant.issuedTo = tokenIssuer(row.refreshTokenIssuedTo ?? null, refreshToken);
      }
      if (accessToken) grant.tokens.push(accessToken);
      grants.set(key, grant);
    }
    await withdrawProviderGrants([...grants.values()], "accounts_removed");
  } catch (error) {
    logger.warn("provider_access.collect_failed", { reason: "accounts_removed", error: errorName(error) });
  }
}

const grantKey = (row: RemovedProviderAccount) => `${row.providerId}\0${row.accountId}`;

/** The kind of a failure only: a message could carry what was being read. */
const errorName = (error: unknown) => (error instanceof Error ? error.name : typeof error);

type RemovedGrantRow = RemovedProviderAccount & { providerId: "google" | "apple" | "microsoft" };
const holdsGrant = (row: RemovedProviderAccount): row is RemovedGrantRow => isWithdrawalProvider(row.providerId);
