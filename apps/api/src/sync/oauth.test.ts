// Runnable self-check (no framework): `npx tsx src/sync/oauth.test.ts` from
// apps/api. Dummy env so @musubi/config (pulled in transitively) can load; set
// before the dynamic import (tsx emits CJS, so a static import would hoist).
import assert from "node:assert";

process.env.DATABASE_URL ??= "postgres://user:pass@localhost:5432/test";
process.env.ENVIRONMENT ??= "dev";
process.env.BETTER_AUTH_URL ??= "http://localhost:7531";

async function main() {
  const { formatEnvelope, symmetricEncrypt } = await import("better-auth/crypto");
  const { auth, isEncryptedToken, UnreadableStoredTokenError } = await import("@musubi/auth");
  const { decryptToken, encryptToken } = await import("../tokenCrypto");
  const { checkStoredSignIns } = await import("../stored_token_key");
  const { isTransientSyncError, ProviderAuthError, STORED_CREDENTIALS_UNREADABLE } = await import("./errors");
  const context = await auth.$context;
  const secret = "test-secret-0123456789abcdefABCDEF"; // gitleaks:allow -- deterministic test secret
  const other = "other-secret-0123456789abcdefABCDE"; // gitleaks:allow -- deterministic test secret
  context.secretConfig = secret;

  // --- the stored form decides, not a failed attempt ---
  const plain = "1//0gL9-refresh_token.value";
  const stored = await encryptToken(plain);
  const foreign = await symmetricEncrypt({ key: other, data: plain });
  assert.equal(isEncryptedToken(await encryptToken("x")), true, "the shortest ciphertext");
  assert.equal(await decryptToken(stored), plain);
  // Tokens stored before encryption, and short or upper-case hex, are no ciphertext.
  for (const token of [plain, "ya29.a0Af_token", "oauth.token_with/slash-", "abcdef0123456789", stored.toUpperCase(), `${stored}0`])
    assert.equal(await decryptToken(token), token);
  for (const token of [null, undefined, ""]) assert.equal(await decryptToken(token), token);
  for (const token of [foreign, `${stored.slice(0, -2)}${stored.endsWith("00") ? "11" : "00"}`, formatEnvelope(9, stored), "$ba$broken"])
    await assert.rejects(decryptToken(token), (error: unknown) =>
      error instanceof UnreadableStoredTokenError && !error.message.includes(token));

  // --- versioned secrets: both forms open ---
  context.secretConfig = { keys: new Map([[2, other]]), currentVersion: 2, legacySecret: secret };
  const versioned = await encryptToken(plain);
  assert.ok(versioned.startsWith("$ba$2$"));
  assert.equal(await decryptToken(versioned), plain);
  assert.equal(await decryptToken(stored), plain);
  context.secretConfig = secret;

  // --- the check at start: what refuses it (what it stores: oauth.integration.test.ts) ---
  // Not a calendar provider, so nothing here is written.
  const pages = (...rows: { refreshToken: string | null; accessToken: string | null; asked?: boolean }[]) => async (after?: string) => {
    const next = after === undefined ? 0 : Number(after) + 1;
    return rows.slice(next, next + 1).map(({ asked, ...row }) => ({ id: String(next), userID: "u", provider: "apple", accountID: "a", ...row,
      syncStatus: asked ? "reconnect_required" : "active", syncErrorCode: asked ? STORED_CREDENTIALS_UNREADABLE : null }));
  };
  const lost = { refreshToken: foreign, accessToken: foreign };
  await checkStoredSignIns(pages());
  await checkStoredSignIns(pages({ refreshToken: plain, accessToken: null }));
  await checkStoredSignIns(pages(lost, { refreshToken: null, accessToken: stored }));
  await checkStoredSignIns(pages({ ...lost, asked: true }));
  for (const rows of [[{ refreshToken: plain, accessToken: null }, lost], [{ ...lost, asked: true }, lost]])
    await assert.rejects(checkStoredSignIns(pages(...rows)), /BETTER_AUTH_SECRET/);

  // A changed secret needs a person: it is reported as an error, not as provider noise.
  assert.equal(isTransientSyncError(new ProviderAuthError("google", STORED_CREDENTIALS_UNREADABLE, undefined, false)), false);

  console.log("token-crypto self-check: OK");
}

main().catch((e) => { console.error(e); process.exit(1); });
