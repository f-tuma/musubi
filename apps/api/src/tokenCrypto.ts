import { auth, isStoredTokenReadable, openStoredToken } from "@musubi/auth";
import { symmetricEncrypt } from "better-auth/crypto";

// OAuth access/refresh tokens are stored encrypted at rest via Better Auth's
// `account.encryptOAuthTokens`. Better Auth transparently decrypts tokens it
// reads through its own flow, but our sync layer reads the `account` columns
// directly (manual refresh + revoke), so we decrypt/encrypt here using the exact
// same key material Better Auth uses — auth.$context.secretConfig — which lives
// outside the database. Tokens are never logged.

async function encryptionKey() {
  return (await auth.$context).secretConfig;
}

/** `openStoredToken` with the configured secret; an absent token stays as it is. */
export async function decryptToken<T extends string | null | undefined>(token: T): Promise<T> {
  return token ? (await openStoredToken(await encryptionKey(), token)) as T : token;
}

export async function isTokenReadable(token: string): Promise<boolean> {
  return isStoredTokenReadable(await encryptionKey(), token);
}

export async function encryptToken(token: string): Promise<string> {
  return symmetricEncrypt({ key: await encryptionKey(), data: token });
}
