import { isEncryptedToken } from "@musubi/auth";
import { logger } from "@musubi/config";
import { getStoredTokenPage, markOAuthAccountActive, markOAuthAccountUnreadable, type StoredSignIn } from "@musubi/db";
import { STORED_CREDENTIALS_UNREADABLE } from "./sync/errors";
import { isTokenReadable } from "./tokenCrypto";

const isMarked = (row: StoredSignIn) => row.syncStatus === "reconnect_required" && row.syncErrorCode === STORED_CREDENTIALS_UNREADABLE;

/**
 * Compares the stored provider sign-ins with the configured secret, before
 * anything syncs. No stored token is changed.
 *
 * - The secret opens none of them: it was changed, and every connected account
 *   would stop syncing. The start is refused and nothing is written. Accounts
 *   that an earlier start already asked to connect again do not count.
 * - It opens some: they prove the secret, so the others are left from an older
 *   one. A calendar account whose refresh token is among them asks its person to
 *   connect again and is not synced.
 * - It opens the refresh token of an account marked that way: the older secret is
 *   back, and the account syncs again.
 */
export async function checkStoredSignIns(readPage: typeof getStoredTokenPage = getStoredTokenPage) {
  let secretProven = false;
  let unexplained = false;
  const lost: StoredSignIn[] = [];
  const restored: StoredSignIn[] = [];
  let after: string | undefined;
  for (;;) {
    const rows = await readPage(after);
    if (!rows.length) break;
    for (const row of rows) {
      for (const token of [row.refreshToken, row.accessToken]) {
        if (!token || !isEncryptedToken(token)) continue;
        const readable = await isTokenReadable(token);
        if (readable) secretProven = true;
        else if (!isMarked(row)) unexplained = true;
        if (token !== row.refreshToken) continue;
        if (readable && isMarked(row)) restored.push(row);
        // Only calendar accounts sync; the others are renewed by the next sign-in.
        if (!readable && row.syncStatus === "active" && ["google", "microsoft"].includes(row.provider)) lost.push(row);
      }
    }
    after = rows[rows.length - 1].id;
  }
  if (unexplained && !secretProven) throw new Error(
    "BETTER_AUTH_SECRET does not open any provider sign-in stored in this database. " +
    "Set it back to the value the server used before (and keep every version in BETTER_AUTH_SECRETS, if you use it). " +
    "Nothing was changed. If that value is lost, see \"API exits because BETTER_AUTH_SECRET does not open the stored sign-ins\" in the troubleshooting guide.",
  );
  for (const row of lost) await markOAuthAccountUnreadable(row, STORED_CREDENTIALS_UNREADABLE);
  for (const row of restored) await markOAuthAccountActive(row.userID, row.provider, row.accountID);
  if (lost.length) logger.error("oauth.stored_sign_ins_unreadable", { accounts: lost.length });
  if (restored.length) logger.info("oauth.stored_sign_ins_restored", { accounts: restored.length });
}
