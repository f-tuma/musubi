import { getStoredTokenPage } from "@musubi/db";
import { decryptToken, isEncryptedToken, UnreadableStoredTokenError } from "./tokenCrypto";

/**
 * Refuses the start when the database holds encrypted provider tokens and the
 * configured secret opens none of them: the secret was changed, and every
 * connected account would stop syncing. One token that opens proves the secret,
 * so a few tokens left from an older one do not stop the server.
 */
export async function assertStoredTokensReadable(readPage: typeof getStoredTokenPage = getStoredTokenPage) {
  let encryptedFound = false;
  let after: string | undefined;
  for (;;) {
    const rows = await readPage(after);
    for (const token of rows.flatMap((row) => [row.refreshToken, row.accessToken])) {
      if (!token || !isEncryptedToken(token)) continue;
      encryptedFound = true;
      try {
        await decryptToken(token);
        return;
      } catch (error) {
        if (!(error instanceof UnreadableStoredTokenError)) throw error;
      }
    }
    if (!rows.length) break;
    after = rows[rows.length - 1].id;
  }
  if (encryptedFound) throw new Error(
    "BETTER_AUTH_SECRET does not open any provider sign-in stored in this database. " +
    "Set it back to the value the server used before (and keep every version in BETTER_AUTH_SECRETS, if you use it). " +
    "Nothing was changed. If that value is lost, see \"API exits because BETTER_AUTH_SECRET does not open the stored sign-ins\" in the troubleshooting guide.",
  );
}
