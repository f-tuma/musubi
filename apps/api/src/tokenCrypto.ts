import { auth } from "@musubi/auth";
import { symmetricDecrypt, symmetricEncrypt } from "better-auth/crypto";

// OAuth access/refresh tokens are stored encrypted at rest via Better Auth's
// `account.encryptOAuthTokens`. Better Auth transparently decrypts tokens it
// reads through its own flow, but our sync layer reads the `account` columns
// directly (manual refresh + revoke), so we decrypt/encrypt here using the exact
// same key material Better Auth uses — auth.$context.secretConfig — which lives
// outside the database. Tokens are never logged.

/** A stored token is encrypted and the configured secret does not open it. */
export class UnreadableStoredTokenError extends Error {
  constructor() {
    super("A stored provider token cannot be read with the configured BETTER_AUTH_SECRET.");
    this.name = "UnreadableStoredTokenError";
  }
}

// The two forms Better Auth writes: `$ba$<version>$<hex>` with versioned
// secrets, otherwise bare lower-case hex of a 24-byte nonce, the ciphertext and
// a 16-byte tag, so at least 41 bytes for a non-empty token.
const BARE_CIPHERTEXT = /^(?:[0-9a-f]{2}){41,}$/;

/**
 * Whether a stored token is ciphertext, decided by its form alone. Tokens stored
 * before encryption hold characters outside hex, so they are never taken for it.
 */
export function isEncryptedToken(token: string): boolean {
  return token.startsWith("$ba$") || BARE_CIPHERTEXT.test(token);
}

async function encryptionKey() {
  return (await auth.$context).secretConfig;
}

/**
 * The token as the provider issued it. Ciphertext that cannot be opened throws
 * `UnreadableStoredTokenError`; it is never returned as if it were a token.
 */
export async function decryptToken<T extends string | null | undefined>(token: T): Promise<T> {
  if (!token || !isEncryptedToken(token)) return token;
  const key = await encryptionKey();
  try {
    return (await symmetricDecrypt({ key, data: token })) as T;
  } catch {
    throw new UnreadableStoredTokenError();
  }
}

export async function encryptToken(token: string): Promise<string> {
  return symmetricEncrypt({ key: await encryptionKey(), data: token });
}
