// Runnable self-check (no framework): `npx tsx src/sync/oauth.test.ts` from
// apps/api. Dummy env so @musubi/config (pulled in transitively) can load; set
// before the dynamic import (tsx emits CJS, so a static import would hoist).
import assert from "node:assert";

process.env.DATABASE_URL ??= "postgres://user:pass@localhost:5432/test";
process.env.ENVIRONMENT ??= "dev";
process.env.BETTER_AUTH_URL ??= "http://localhost:7531";

async function main() {
  // --- token-at-rest encryption interop with Better Auth (tokenCrypto) ---
  const { symmetricEncrypt, symmetricDecrypt } = await import("better-auth/crypto");
  const secret = "test-secret-0123456789abcdefABCDEF"; // gitleaks:allow -- deterministic test secret

  // Round-trips with a plain string key — the single-secret setup Musubi uses,
  // where Better Auth's secretConfig IS the secret string.
  const plain = "1//0gL9-refresh_token.value";
  const ciphertext = await symmetricEncrypt({ key: secret, data: plain });
  assert.equal(await symmetricDecrypt({ key: secret, data: ciphertext }), plain);

  // Mirror of tokenCrypto.isLikelyEncrypted: our bare-hex ciphertext is detected,
  // but real OAuth tokens (with / . _ -) are NOT — so pre-encryption plaintext
  // passes through untouched instead of being fed to a doomed decrypt.
  const likelyEncrypted = (t: string) => t.startsWith("$ba$") || (t.length % 2 === 0 && /^[0-9a-f]+$/i.test(t));
  assert.equal(likelyEncrypted(ciphertext), true);
  assert.equal(likelyEncrypted("1//0gL9-refresh_token.value"), false);
  assert.equal(likelyEncrypted("oauth.token_with/slash-"), false);

  console.log("token-crypto self-check: OK");
}

main().catch((e) => { console.error(e); process.exit(1); });
