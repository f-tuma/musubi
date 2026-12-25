import { symmetricDecrypt, type SecretConfig } from "better-auth/crypto";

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

/**
 * The token as the provider issued it. Ciphertext that `key` does not open throws
 * `UnreadableStoredTokenError`; it is never returned as if it were a token.
 */
export async function openStoredToken(key: string | SecretConfig, token: string): Promise<string> {
  if (!isEncryptedToken(token)) return token;
  try {
    return await symmetricDecrypt({ key, data: token });
  } catch {
    throw new UnreadableStoredTokenError();
  }
}

export async function isStoredTokenReadable(key: string | SecretConfig, token: string): Promise<boolean> {
  try {
    await openStoredToken(key, token);
    return true;
  } catch (error) {
    if (error instanceof UnreadableStoredTokenError) return false;
    throw error;
  }
}
