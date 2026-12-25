import { and, asc, eq, gt, isNotNull, isNull, or, sql } from "drizzle-orm";
import { account, db, externalCalendars } from "../index";
import type { GoogleCheck } from "@musubi/types";
import type { DbTransaction } from "./calendars";
import { lockCalendarLifecycle, lockUserLifecycle } from "./calendar-lifecycle";
import { retireExternalSourceReads } from "./source-read-lifecycle";
import { refreshedOAuthScope } from "./oauth-scopes";
import { resumeOutboxAfterSignIn } from "./outbox-sign-in";

// OAuth calendar-provider account status/tokens — operates on the Better Auth
// `account` table, not the sync tables. (Sync lives in queries/external.ts.)
// Provider-generic: google and microsoft share the exact same lifecycle
// (linked → active → reconnect_required → relinked).

// Kept for callers that only need to identify calendar-provider grants.
export const CALENDAR_SCOPE: Record<string, string> = {
  google: "https://www.googleapis.com/auth/calendar.events",
  microsoft: "Calendars.ReadWrite",
};

// Calendar eligibility is independent of the optional Tasks grant.
export const TASK_SCOPE: Record<string, string> = {
  google: "https://www.googleapis.com/auth/tasks",
  microsoft: "Tasks.ReadWrite",
};

export function hasProviderSyncScopes(provider: string, scope = "") {
  return Boolean(CALENDAR_SCOPE[provider] && scope.split(/[\s,]+/).includes(CALENDAR_SCOPE[provider]));
}

export function hasProviderTaskScope(provider: string, scope = "") {
  return Boolean(TASK_SCOPE[provider] && scope.split(/[\s,]+/).includes(TASK_SCOPE[provider]));
}

export async function hasOAuthTaskScope(userID: string, provider: string, accountID: string) {
  const credentials = await getOAuthCredentials(userID, provider, accountID);
  return hasProviderTaskScope(provider, credentials?.scope ?? "");
}

export async function oauthConnectionCheck(userID: string, provider: string): Promise<GoogleCheck> {
  const [row] = await db.select()
    .from(account)
    .where(and(
      eq(account.userId, userID),
      eq(account.providerId, provider),
    ));

  const isLinked = !!row;
  const calendarConnected = row?.syncStatus === "active" && !!row.refreshToken &&
    hasProviderSyncScopes(provider, row.scope ?? "");

  return { isLinked, calendarConnected }
}

// account ids of the user's accounts that granted calendar access — used by
// the adapters' listAccounts (one row per connected account).
export async function getOAuthAccountIDs(userID: string, provider: string, accountID?: string): Promise<string[]> {
  const rows = await db.select({
    accountId: account.accountId,
    scope: account.scope,
    refreshToken: account.refreshToken,
    syncStatus: account.syncStatus,
    syncErrorCode: account.syncErrorCode,
  })
    .from(account)
    .where(and(eq(account.userId, userID), eq(account.providerId, provider),
      accountID === undefined ? undefined : eq(account.accountId, accountID)));
  // Require a refresh token too — same bar as oauthConnectionCheck's
  // `calendarConnected`. Permanently revoked accounts stay excluded, while an
  // insufficient-scope status self-heals when the stored grant is actually full.
  const accountIDs: string[] = [];
  const statusUpdates: Promise<unknown>[] = [];
  for (const row of rows) {
    if (!row.refreshToken) continue;
    const hasScopes = hasProviderSyncScopes(provider, row.scope ?? "");
    if (row.syncStatus === "active") {
      if (hasScopes) accountIDs.push(row.accountId);
      else {
        statusUpdates.push(markOAuthAccountReconnectRequired(
          userID,
          provider,
          row.accountId,
          "insufficient_scope",
        ));
      }
      continue;
    }
    if (
      hasScopes &&
      row.syncStatus === "reconnect_required" &&
      row.syncErrorCode === "insufficient_scope"
    ) {
      accountIDs.push(row.accountId);
      statusUpdates.push(markOAuthAccountActive(userID, provider, row.accountId));
    }
  }
  await Promise.all(statusUpdates);
  return accountIDs;
}

export async function getOAuthCredentials(userID: string, provider: string, accountID: string) {
  const [row] = await db.select({
    id: account.id,
    scope: account.scope,
    accessToken: account.accessToken,
    refreshToken: account.refreshToken,
    accessTokenExpiresAt: account.accessTokenExpiresAt,
    syncStatus: account.syncStatus,
    syncErrorCode: account.syncErrorCode,
    syncErrorSubtype: account.syncErrorSubtype,
    syncReadGeneration: account.syncReadGeneration,
  })
    .from(account)
    .where(and(
      eq(account.userId, userID),
      eq(account.providerId, provider),
      eq(account.accountId, accountID),
    ));

  return row;
}

/** Minimal current budget identity, without credential material. Logical OAuth
 * addresses are not unique in this schema: ambiguity is unavailable, never an
 * arbitrary first row. Exact scope is evidence, not capability authorization:
 * availability-only/profile calls have their own native/source scope gates.
 * Execution still revalidates after credential waits. */
export async function getOwnedOAuthBudgetBinding(userID: string, provider: string, accountID: string) {
  if (!["google", "microsoft"].includes(provider)) return null;
  const rows = await db.select({ id: account.id, generation: account.syncReadGeneration,
    scope: account.scope, status: account.syncStatus,
    hasRefreshToken: sql<boolean>`coalesce(length(${account.refreshToken}),0)>0`,
  }).from(account).where(and(eq(account.userId, userID), eq(account.providerId, provider), eq(account.accountId, accountID))).limit(2);
  const row = rows[0];
  if (rows.length !== 1 || !row?.hasRefreshToken || row.status !== "active") return null;
  return { ...row, userID, provider, accountID };
}

type OAuthCredentialSnapshot = NonNullable<Awaited<ReturnType<typeof getOAuthCredentials>>>;

// Refresh HTTP runs without a row lock. Compare the exact grant it used before
// saving its result: a disconnect, relink or another process's refresh wins.
// The monotonic generation also detects a grant that loses and regains exactly
// the same credential values while HTTP is in flight (scope/status/refresh-presence ABA).
function unchangedOAuthCredentials(expected?: OAuthCredentialSnapshot) {
  if (!expected) return undefined;
  return and(
    eq(account.id, expected.id),
    eq(account.syncReadGeneration, expected.syncReadGeneration),
    expected.accessToken === null ? isNull(account.accessToken) : eq(account.accessToken, expected.accessToken),
    expected.refreshToken === null ? isNull(account.refreshToken) : eq(account.refreshToken, expected.refreshToken),
    expected.accessTokenExpiresAt === null ? isNull(account.accessTokenExpiresAt) : eq(account.accessTokenExpiresAt, expected.accessTokenExpiresAt),
    expected.scope === null ? isNull(account.scope) : eq(account.scope, expected.scope),
    eq(account.syncStatus, expected.syncStatus),
  );
}

function oauthSourcePredicate(userID: string, provider: string, accountID?: string) {
  return and(eq(externalCalendars.userID, userID), eq(externalCalendars.provider, provider), accountID === undefined ? undefined : eq(externalCalendars.accountID, accountID))!;
}
/** Retirement uses user -> complete calendar set -> account/source rows. User
 * exclusion also fences a first mirror being imported during OAuth relink. */
async function withOAuthReadLifecycle<T>(userID: string, provider: string, accountID: string | undefined, change: (tx: DbTransaction) => Promise<T>) {
  return db.transaction(async tx => {
    await lockUserLifecycle(tx, [userID], "exclusive");
    const sources = await tx.select({ calendarID: externalCalendars.calendarID }).from(externalCalendars).where(oauthSourcePredicate(userID, provider, accountID));
    await lockCalendarLifecycle(tx, sources.flatMap(source => source.calendarID ? [source.calendarID] : []), "exclusive");
    return change(tx);
  });
}

export async function updateOAuthTokens(
  userID: string,
  provider: string,
  accountID: string,
  tokens: { accessToken: string; accessTokenExpiresAt: Date; refreshToken?: string; scope?: string },
  expected?: OAuthCredentialSnapshot,
) {
  const save = (tx: Pick<DbTransaction, "update">, scope: string | undefined) => tx.update(account)
    .set({
      accessToken: tokens.accessToken,
      accessTokenExpiresAt: tokens.accessTokenExpiresAt,
      ...(tokens.refreshToken ? { refreshToken: tokens.refreshToken } : {}),
      ...(scope === undefined ? {} : { scope }),
    })
    .where(and(
      eq(account.userId, userID),
      eq(account.providerId, provider),
      eq(account.accountId, accountID),
      unchangedOAuthCredentials(expected),
    ))
    .returning({ id: account.id });
  try {
    // A normal token refresh leaves read authority unchanged. An explicitly
    // changed grant retires old reads atomically without touching write epochs.
    const scope = expected ? refreshedOAuthScope(expected.scope, tokens.scope) : tokens.scope;
    if (scope === undefined) return (await save(db, undefined)).length > 0;
    return await withOAuthReadLifecycle(userID, provider, accountID, async tx => {
      const [before] = await tx.select({ scope: account.scope }).from(account).where(and(eq(account.userId, userID), eq(account.providerId, provider), eq(account.accountId, accountID))).for("update");
      const changedScope = refreshedOAuthScope(before?.scope ?? null, scope);
      const rows = await save(tx, changedScope);
      if (rows.length && changedScope !== undefined) await retireExternalSourceReads(tx, oauthSourcePredicate(userID, provider, accountID));
      return rows.length > 0;
    });
  } catch { throw new Error("OAuth credential update failed"); }
}

export async function markOAuthAccountReconnectRequired(
  userID: string,
  provider: string,
  accountID: string,
  errorCode: string,
  errorSubtype?: string,
  expected?: OAuthCredentialSnapshot,
) {
  try { return await withOAuthReadLifecycle(userID, provider, accountID, async tx => {
  const rows = await tx.update(account)
    .set({
      accessToken: null,
      refreshToken: null,
      accessTokenExpiresAt: null,
      refreshTokenExpiresAt: null,
      syncStatus: "reconnect_required",
      syncErrorCode: errorCode,
      syncErrorSubtype: errorSubtype ?? null,
      syncDisabledAt: new Date(),
    })
    .where(and(
      eq(account.userId, userID),
      eq(account.providerId, provider),
      eq(account.accountId, accountID),
      unchangedOAuthCredentials(expected),
    ))
    .returning({ id: account.id });
  if (rows.length) await retireExternalSourceReads(tx, oauthSourcePredicate(userID, provider, accountID));
  return rows.length > 0;
  }); } catch { throw new Error("OAuth account status update failed"); }
}

// Better Auth calls this after a successful OAuth relink updates the account.
// The changes that waited for the sign-in go out again with it.
export async function markOAuthAccountActive(userID: string, provider: string, accountID: string) {
  await withOAuthReadLifecycle(userID, provider, accountID, async tx => {
  const [before] = await tx.select({ status: account.syncStatus }).from(account).where(and(eq(account.userId, userID), eq(account.providerId, provider), eq(account.accountId, accountID))).for("update");
  await tx.update(account)
    .set({ syncStatus: "active", syncErrorCode: null, syncErrorSubtype: null, syncDisabledAt: null })
    .where(and(
      eq(account.userId, userID),
      eq(account.providerId, provider),
      eq(account.accountId, accountID),
    ));
  if (before && before.status !== "active") await retireExternalSourceReads(tx, oauthSourcePredicate(userID, provider, accountID));
  await resumeOutboxAfterSignIn(tx, { userID, provider, accountID });
  });
}

// Provider-wide legacy cleanup. Do not use this for an account-specific
// disconnect; it intentionally clears every matching account for the user.
export async function cleanProviderOAuthTokens(userID: string, provider: string) {
  await withOAuthReadLifecycle(userID, provider, undefined, async tx => {
  await tx.update(account).set({
    refreshToken: null,
    accessToken: null,
    accessTokenExpiresAt: null,
    refreshTokenExpiresAt: null,
    scope: null,
    syncStatus: "active",
    syncErrorCode: null,
    syncErrorSubtype: null,
    syncDisabledAt: null,
  })
    .where(and(
      eq(account.userId, userID),
      eq(account.providerId, provider),
    ));
  await retireExternalSourceReads(tx, oauthSourcePredicate(userID, provider));
  });
}

// Account-scoped fallback for the modern disconnect flow. Better Auth may
// refuse to unlink a login's last account; in that case calendar sync must stop
// without clearing credentials for sibling accounts of the same provider.
export async function cleanOAuthAccountTokens(
  userID: string,
  provider: string,
  accountID: string,
) {
  await withOAuthReadLifecycle(userID, provider, accountID, async tx => {
  await tx.update(account).set({
    refreshToken: null,
    accessToken: null,
    accessTokenExpiresAt: null,
    refreshTokenExpiresAt: null,
    scope: null,
    syncStatus: "active",
    syncErrorCode: null,
    syncErrorSubtype: null,
    syncDisabledAt: null,
  })
    .where(and(
      eq(account.userId, userID),
      eq(account.providerId, provider),
      eq(account.accountId, accountID),
    ));
  await retireExternalSourceReads(tx, oauthSourcePredicate(userID, provider, accountID));
  });
}

export type StoredSignIn = Awaited<ReturnType<typeof getStoredTokenPage>>[number];

/**
 * Asks the person to connect the account again and stops its sync, like
 * `markOAuthAccountReconnectRequired`, but keeps the stored tokens: the secret
 * that opens them may come back.
 */
export async function markOAuthAccountUnreadable(signIn: StoredSignIn, errorCode: string) {
  const { userID, provider, accountID } = signIn;
  return withOAuthReadLifecycle(userID, provider, accountID, async tx => {
    const rows = await tx.update(account)
      .set({ syncStatus: "reconnect_required", syncErrorCode: errorCode, syncErrorSubtype: null, syncDisabledAt: new Date() })
      .where(and(eq(account.id, signIn.id), eq(account.syncStatus, "active"), eq(account.refreshToken, signIn.refreshToken!)))
      .returning({ id: account.id });
    if (rows.length) await retireExternalSourceReads(tx, oauthSourcePredicate(userID, provider, accountID));
    return rows.length > 0;
  });
}

/** Stored token material of all users, a page at a time in id order; empty after the last page. */
export async function getStoredTokenPage(afterID?: string) {
  return db.select({
    id: account.id, userID: account.userId, provider: account.providerId, accountID: account.accountId,
    refreshToken: account.refreshToken, accessToken: account.accessToken,
    syncStatus: account.syncStatus, syncErrorCode: account.syncErrorCode,
  })
    .from(account)
    .where(and(
      or(isNotNull(account.refreshToken), isNotNull(account.accessToken)),
      afterID === undefined ? undefined : gt(account.id, afterID),
    ))
    .orderBy(asc(account.id))
    .limit(500);
}

/**
 * A user's OAuth rows as needed to withdraw Musubi's access at the provider:
 * the stored token material and whether a row of ANOTHER user on this server
 * uses the same provider account. A provider's grant belongs to the provider
 * account, not to the row, so withdrawing it would cut that other user off too.
 * `onlyAccountID` narrows it to one connected account.
 */
export async function getProviderGrantRows(userID: string, onlyProvider?: string, onlyAccountID?: string) {
  return db.select({
    id: account.id,
    provider: account.providerId,
    accountID: account.accountId,
    refreshToken: account.refreshToken,
    accessToken: account.accessToken,
    // Outer columns are written out: inside a subquery on the same table an
    // unqualified column would bind to the inner row.
    usedByAnotherUser: sql<boolean>`exists (
      select 1 from "account" other
      where other.provider_id = "account"."provider_id"
        and other.account_id = "account"."account_id"
        and other.user_id <> "account"."user_id")`,
  })
    .from(account)
    .where(and(
      eq(account.userId, userID),
      onlyProvider === undefined ? undefined : eq(account.providerId, onlyProvider),
      onlyAccountID === undefined ? undefined : eq(account.accountId, onlyAccountID),
    ))
    .orderBy(account.id);
}

/**
 * Whether any row on this server holds a token for this provider account
 * right now. Asked after a person's own credentials were removed: a hit then
 * means a connection made since, or one of another user.
 */
export async function providerAccountHasGrant(provider: string, accountID: string) {
  const [row] = await db.select({ id: account.id })
    .from(account)
    .where(and(
      eq(account.providerId, provider),
      eq(account.accountId, accountID),
      sql`(coalesce(length(${account.refreshToken}), 0) > 0 or coalesce(length(${account.accessToken}), 0) > 0)`,
    ))
    .limit(1);
  return Boolean(row);
}

/** Whether any row on this server, with or without tokens, is linked to this provider account. */
export async function providerAccountLinked(provider: string, accountID: string) {
  const [row] = await db.select({ id: account.id })
    .from(account)
    .where(and(eq(account.providerId, provider), eq(account.accountId, accountID)))
    .limit(1);
  return Boolean(row);
}
