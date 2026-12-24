// Provider access is withdrawn when an account is deleted or a provider
// account is disconnected. Real routes, real PostgreSQL; Google's and Apple's
// revocation endpoints are replaced at `fetch`, the only seam they share.
//
// Run: ENVIRONMENT=test DATABASE_URL=... tsx src/handlers/user_provider_access.integration.test.ts
import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { runInNewContext } from "node:vm";

const SERVICES_ID = "test.musubi.signin";
// Apple's browser flow has to be configured before @musubi/config is read.
process.env.APPLE_SERVICES_ID = SERVICES_ID;
process.env.APPLE_TEAM_ID = "TEAM123456";
process.env.APPLE_KEY_ID = "KEY1234567";
process.env.APPLE_CLIENT_ID = "dev.frgtn.musubi"; // BUNDLE_ID, set before the constants exist
process.env.APPLE_PRIVATE_KEY = generateKeyPairSync("ec", { namedCurve: "P-256" })
  .privateKey.export({ format: "pem", type: "pkcs8" })
  .toString();

const GOOGLE = "https://oauth2.googleapis.com/revoke";
const APPLE = "https://appleid.apple.com/auth/revoke";
const APPLE_TOKEN = "https://appleid.apple.com/auth/token";
const BUNDLE_ID = "dev.frgtn.musubi";

type ProviderCall = { url: string; body: URLSearchParams; userRowsLeft: number };
type Reply = (call: ProviderCall, signal: AbortSignal | undefined) => Promise<Response> | Response;

async function main() {
  assert.equal(process.env.ENVIRONMENT, "test");
  const { eq, inArray } = await import("drizzle-orm");
  const express = (await import("express")).default;
  const { auth } = await import("@musubi/auth");
  const { logger } = await import("@musubi/config");
  const { account, caldavAccounts, db, user } = await import("@musubi/db");
  const { handlerConfirmDeleteUser } = await import("./users");
  const { handlerDeleteAccountPage } = await import("./pages");
  const { handlerDisconnectAccount } = await import("./connections");
  const { handlerRevokeGoogle } = await import("./google");
  const { handlerStoreAppleAuthorization } = await import("./apple");
  const { decryptToken } = await import("../tokenCrypto");
  const { middlewareErrorHandler } = await import("../middleware/error_handler");
  const { registerAccountDeletionWithdrawal } = await import("../provider_access");
  const { encryptToken } = await import("../tokenCrypto");

  registerAccountDeletionWithdrawal();
  const ctx = await auth.$context;

  // Every log record, as error tracking would receive it.
  const records: string[] = [];
  logger.sink = (level, message, fields) => records.push(JSON.stringify({ level, message, fields }));

  // The fake providers. `watch` is the user whose rows are counted at the
  // moment a provider is called, to prove the deletion came first.
  const calls: ProviderCall[] = [];
  let reply: Reply = () => new Response(null, { status: 200 });
  // Apple's token endpoint, where the native app's authorization code is exchanged.
  const exchanges: URLSearchParams[] = [];
  let exchangeReply: (body: URLSearchParams) => Promise<Response> | Response = () => new Response(null, { status: 500 });
  let watch = "";
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === APPLE_TOKEN) {
      const body = new URLSearchParams(String(init?.body));
      exchanges.push(body);
      return exchangeReply(body);
    }
    if (url !== GOOGLE && url !== APPLE) return realFetch(input, init);
    const userRowsLeft = watch ? (await db.select({ id: user.id }).from(user).where(eq(user.id, watch))).length : -1;
    const call = { url, body: new URLSearchParams(String(init?.body)), userRowsLeft };
    calls.push(call);
    return reply(call, init?.signal ?? undefined);
  }) as typeof fetch;

  const users: string[] = [];
  const makeUser = async () => {
    const id = `provider-access-${randomUUID()}`;
    users.push(id);
    await db.insert(user).values({ id, name: id, email: `${id}@example.test` });
    return id;
  };
  const link = (userId: string, providerId: string, accountId: string, tokens: { refresh?: string; access?: string; id?: string } = {}) =>
    db.insert(account).values({
      id: randomUUID(),
      userId,
      providerId,
      accountId,
      refreshToken: tokens.refresh ?? null,
      accessToken: tokens.access ?? null,
      idToken: tokens.id ?? null,
    });
  const deletionToken = async (userId: string) => {
    const token = randomUUID();
    await ctx.internalAdapter.createVerificationValue({
      identifier: `delete-account-${token}`,
      value: userId,
      expiresAt: new Date(Date.now() + 60_000),
    });
    return token;
  };

  const app = express();
  app.use(express.json());
  app.post("/api/v1/users/delete/confirm", handlerConfirmDeleteUser);
  app.get("/delete-account", handlerDeleteAccountPage);
  // The session lookup is replaced; everything behind it is the real handler.
  const as = (req: { headers: Record<string, unknown>; user?: unknown }, _res: unknown, next: () => void) => {
    req.user = { id: String(req.headers["x-test-user"]) };
    next();
  };
  app.post("/api/v1/connections/disconnect", as as never, (req, res, next) => handlerDisconnectAccount(req, res).catch(next));
  app.post("/api/v1/google/revoke", as as never, (req, res, next) => handlerRevokeGoogle(req, res).catch(next));
  app.post("/api/v1/users/apple/authorization", as as never, (req, res, next) => handlerStoreAppleAuthorization(req, res).catch(next));
  app.use(middlewareErrorHandler);
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const post = (path: string, body: unknown, userId?: string) =>
    realFetch(origin + path, {
      method: "POST",
      headers: { "content-type": "application/json", ...(userId ? { "x-test-user": userId } : {}) },
      body: JSON.stringify(body),
    });
  const confirm = (token: string) => post("/api/v1/users/delete/confirm", { token });
  const outcomes = (providers: { provider: string; outcome: string }[]) =>
    providers.map(({ provider, outcome }) => `${provider}:${outcome}`).sort();
  const tokensSent = () => calls.map((call) => `${new URL(call.url).hostname} ${call.body.get("token")}`);
  /**
   * What the served deletion page shows for an answer of the confirm route:
   * its own script, run against the few DOM calls it makes.
   */
  const pageLines = async (providers: unknown, unknown = false) => {
    const html = await (await realFetch(`${origin}/delete-account`)).text();
    const script = html.slice(html.indexOf("<script>") + 8, html.lastIndexOf("</script>"));
    type Node = { tag: string; text: string; href?: string; children: Node[]; hidden: boolean };
    const node = (tag: string) => {
      const self = {
        tag,
        text: "",
        href: undefined as string | undefined,
        children: [] as Node[],
        hidden: true,
        appendChild: (child: Node) => self.children.push(child),
        addEventListener: () => undefined,
        classList: { add: () => (self.hidden = true), remove: () => (self.hidden = false) },
        get textContent() {
          return self.text;
        },
        set textContent(value: string) {
          self.text = value;
        },
      };
      return self;
    };
    const byId = new Map<string, ReturnType<typeof node>>();
    const document = {
      createElement: node,
      createTextNode: (text: string) => ({ tag: "#text", text, children: [], hidden: false }),
      getElementById: (id: string) => byId.get(id) ?? byId.set(id, node(id)).get(id)!,
    };
    const context = { document, location: { search: "" }, URLSearchParams, fetch: undefined } as Record<string, unknown>;
    runInNewContext(`${script}\n;${unknown ? "showUnknown()" : `showProviders(${JSON.stringify(providers)})`};`, context);
    const render = (item: Node): string =>
      item.tag === "a" ? `[${item.text}](${item.href})` : item.text + item.children.map(render).join("");
    const list = document.getElementById("providers");
    // The box appears only when there is something to say.
    assert.equal(document.getElementById("access").hidden, list.children.length === 0);
    return (list.children as Node[]).map(render);
  };
  const jwtPayload = (jwt: string) => JSON.parse(Buffer.from(jwt.split(".")[1]!, "base64url").toString()) as { sub?: string };
  const fakeIdToken = (sub: string, aud = BUNDLE_ID, iss = "https://appleid.apple.com") =>
    `e30.${Buffer.from(JSON.stringify({ aud, iss, sub })).toString("base64url")}.signature`;
  const secrets: string[] = [];
  const secret = (value: string) => {
    secrets.push(value);
    return value;
  };

  try {
    // ── 1. Deletion: every kind of row, each provider treated as it allows ──
    {
      const person = await makeUser();
      watch = person;
      await link(person, "credential", person);
      // Stored encrypted, as Better Auth writes them, with characters a URL would mangle.
      const googleRefresh = secret("1//refresh+A/with=odd&chars");
      await link(person, "google", "google-A", {
        refresh: await encryptToken(googleRefresh),
        access: await encryptToken(secret("ya29.access-A")),
      });
      // A second row for the same Google account: one grant, one call.
      await link(person, "google", "google-A", { access: secret("ya29.access-A-duplicate") });
      // A second Google account whose refresh token Google no longer knows.
      await link(person, "google", "google-B", { refresh: secret("1//refresh-B-stale"), access: secret("ya29.access-B") });
      // Apple: the browser flow leaves a refresh token, the native flow only an identity token.
      await link(person, "apple", "apple-web", { refresh: secret("apple-refresh-web") });
      await link(person, "apple", "apple-native", { id: secret("apple.identity.token") });
      await link(person, "microsoft", "ms-1", { refresh: secret("ms-refresh"), access: secret("ms-access") });
      await db.insert(caldavAccounts).values({
        userID: person,
        serverUrl: "https://caldav.example.test",
        username: "someone",
        encryptedPassword: secret("caldav-ciphertext"),
      });
      reply = (call) =>
        call.body.get("token") === "1//refresh-B-stale"
          ? Response.json({ error: "invalid_token" }, { status: 400 })
          : new Response(null, { status: 200 });

      const response = await confirm(await deletionToken(person));
      const text = await response.text();
      assert.equal(response.status, 200, text);
      assert.deepEqual(outcomes(JSON.parse(text).providers), [
        "apple:no_token",
        "apple:withdrawn",
        "caldav:not_supported",
        "google:withdrawn",
        "google:withdrawn",
        "microsoft:not_supported",
      ]);
      assert.deepEqual(await db.select().from(user).where(eq(user.id, person)), []);
      assert.deepEqual(await db.select().from(account).where(eq(account.userId, person)), []);
      assert.deepEqual(tokensSent().sort(), [
        // Sent as both Apple clients: the row does not say which one the token belongs to.
        "appleid.apple.com apple-refresh-web",
        "appleid.apple.com apple-refresh-web",
        // Decrypted, and sent once although two rows hold a token for it.
        `oauth2.googleapis.com ${googleRefresh}`,
        // The stale refresh token, then the access token that was still live.
        "oauth2.googleapis.com 1//refresh-B-stale",
        "oauth2.googleapis.com ya29.access-B",
      ]);
      // The data was gone before any provider was asked.
      assert.deepEqual(calls.map((call) => call.userRowsLeft), [0, 0, 0, 0, 0]);
      const apple = calls.filter((call) => call.url === APPLE);
      assert.deepEqual(apple.map((call) => call.body.get("client_id")), [SERVICES_ID, BUNDLE_ID]);
      // Each secret is a signed JWT that speaks for the client it accompanies.
      for (const call of apple) assert.equal(jwtPayload(call.body.get("client_secret")!).sub, call.body.get("client_id"));
      // The token travels in the body, encoded, never in the address.
      assert.ok(calls.every((call) => !call.url.includes("?")));

      // The confirmation page turns that answer into one line per provider.
      assert.deepEqual(await pageLines(JSON.parse(text).providers), [
        "Google: Musubi\u2019s access has been withdrawn.",
        "Apple: Musubi could not withdraw its access for every connected account. Remove it here: [Apple Account, Sign in with Apple](https://account.apple.com)",
        "Microsoft does not let an app withdraw its own access. Remove Musubi here: [Personal account](https://account.live.com/consent/Manage) \u00b7 [Work or school account](https://myapps.microsoft.com)",
        "Musubi cannot withdraw a calendar password. Remove the app-specific password, or change the password at your calendar provider: [Apple app-specific passwords](https://account.apple.com)",
      ]);
      // A provider name the page does not know, or markup in place of one, shows nothing.
      assert.deepEqual(await pageLines([{ provider: "<img src=x onerror=alert(1)>", outcome: "withdrawn" }]), []);

      // When the server could not read the grants, the page names every provider.
      assert.deepEqual(await pageLines([], true), [
        "Musubi could not check its access at your providers. If you connected an account, remove Musubi there: [Google](https://myaccount.google.com/permissions) \u00b7 [Apple](https://account.apple.com) \u00b7 [Microsoft](https://account.live.com/consent/Manage)",
      ]);

      // A repeated confirmation: the link is used up and no provider is asked again.
      const before = calls.length;
      assert.equal((await confirm("no-such-token")).status, 400);
      assert.equal(calls.length, before);

      // Nothing secret or personal in the answer or in any log record.
      const withdrawals = records.filter((record) => record.includes("provider_access.withdrawal"));
      assert.equal(withdrawals.length, 6);
      for (const haystack of [text, ...records]) {
        for (const needle of [...secrets, person, "google-A", "google-B", "apple-web", "ms-1", "someone"]) {
          assert.ok(!haystack.includes(needle), `"${needle}" leaked into: ${haystack.slice(0, 200)}`);
        }
      }
      assert.deepEqual(
        [...new Set(withdrawals.flatMap((record) => Object.keys(JSON.parse(record).fields)))].sort(),
        ["outcome", "provider", "reason"],
      );
    }

    // ── 2. A provider that fails, and one that never answers ───────────────
    {
      const person = await makeUser();
      watch = person;
      await link(person, "google", "google-down", { refresh: "1//refresh-down" });
      reply = () => new Response("upstream trouble", { status: 503 });
      calls.length = 0;
      const refused = await confirm(await deletionToken(person));
      assert.equal(refused.status, 200);
      assert.deepEqual(outcomes((await refused.json()).providers), ["google:failed"]);
      assert.deepEqual(await db.select().from(user).where(eq(user.id, person)), []);
      // One attempt, no retry loop.
      assert.equal(calls.length, 1);

      const silent = await makeUser();
      watch = silent;
      await link(silent, "google", "google-silent", { refresh: "1//refresh-silent" });
      reply = (_call, signal) =>
        new Promise((_resolve, reject) => signal?.addEventListener("abort", () => reject(signal.reason), { once: true }));
      calls.length = 0;
      const started = Date.now();
      const unanswered = await confirm(await deletionToken(silent));
      const waited = Date.now() - started;
      assert.equal(unanswered.status, 200);
      assert.deepEqual(outcomes((await unanswered.json()).providers), ["google:failed"]);
      // Deleted before the provider was asked, and the wait is bounded.
      assert.deepEqual(calls.map((call) => call.userRowsLeft), [0]);
      assert.ok(waited < 8_500, `waited ${waited} ms for a provider that never answered`);
      assert.deepEqual(await db.select().from(user).where(eq(user.id, silent)), []);
    }

    // ── 3. A Google account that another user here also uses stays ─────────
    {
      const leaving = await makeUser();
      const staying = await makeUser();
      watch = "";
      await link(leaving, "google", "google-shared", { refresh: "1//refresh-leaving" });
      await link(staying, "google", "google-shared", { refresh: "1//refresh-staying" });
      reply = () => new Response(null, { status: 200 });
      calls.length = 0;
      const response = await confirm(await deletionToken(leaving));
      const { providers } = await response.json();
      assert.deepEqual(outcomes(providers), ["google:shared"]);
      assert.deepEqual(await pageLines(providers), [
        "Google: access was left in place, because another Musubi account on this server uses the same Google account. To remove it anyway: [Google Account, third-party access](https://myaccount.google.com/permissions)",
      ]);
      assert.equal(calls.length, 0);
      assert.equal((await db.select().from(account).where(eq(account.userId, staying))).length, 1);
    }

    // ── 4. Better Auth's own deletion route withdraws as well ──────────────
    {
      const person = await makeUser();
      watch = person;
      await link(person, "google", "google-native", { refresh: "1//refresh-native" });
      const login = await ctx.internalAdapter.createSession(person);
      calls.length = 0;
      const response = await auth.handler(
        new Request(`http://127.0.0.1:7531/api/auth/delete-user/callback?token=${await deletionToken(person)}`, {
          headers: { authorization: `Bearer ${login.token}` },
        }),
      );
      assert.equal(response.status, 200, await response.text());
      assert.deepEqual(await db.select().from(user).where(eq(user.id, person)), []);
      assert.deepEqual(tokensSent(), ["oauth2.googleapis.com 1//refresh-native"]);
      assert.deepEqual(calls.map((call) => call.userRowsLeft), [0]);
    }

    // ── 5. Disconnecting one provider account in settings ─────────────────
    {
      const person = await makeUser();
      const other = await makeUser();
      watch = "";
      await link(person, "credential", person);
      await link(person, "google", "google-one", { refresh: "1//refresh-one" });
      await link(person, "google", "google-two", { refresh: "1//refresh-two" });
      await link(person, "google", "google-also-theirs", { refresh: "1//refresh-mine" });
      await link(other, "google", "google-also-theirs", { refresh: "1//refresh-theirs" });
      const stored = async (accountId: string) =>
        (await db.select().from(account).where(eq(account.accountId, accountId))).map((row) => row.refreshToken);

      calls.length = 0;
      const one = await post("/api/v1/connections/disconnect", { provider: "google", accountId: "google-one" }, person);
      const oneText = await one.text();
      assert.equal(one.status, 200, oneText);
      assert.deepEqual(JSON.parse(oneText), { providers: [{ provider: "google", outcome: "withdrawn" }] });
      // Withdrawn at Google with its own token; its credentials are gone here.
      assert.deepEqual(tokensSent(), ["oauth2.googleapis.com 1//refresh-one"]);
      assert.deepEqual((await stored("google-one")).filter(Boolean), []);
      // The sibling account is untouched.
      assert.deepEqual(await stored("google-two"), ["1//refresh-two"]);

      // A grant another user's row uses is disconnected here but not withdrawn.
      calls.length = 0;
      const shared = await post("/api/v1/connections/disconnect", { provider: "google", accountId: "google-also-theirs" }, person);
      assert.equal(shared.status, 200);
      // The person is told that the access stayed, and why.
      assert.deepEqual(await shared.json(), { providers: [{ provider: "google", outcome: "shared" }] });
      assert.equal(calls.length, 0);
      assert.deepEqual((await stored("google-also-theirs")).filter(Boolean), ["1//refresh-theirs"]);

      // An unreachable Google does not stop a disconnect.
      reply = () => {
        throw new Error("network down");
      };
      calls.length = 0;
      const down = await post("/api/v1/connections/disconnect", { provider: "google", accountId: "google-two" }, person);
      assert.equal(down.status, 200);
      assert.deepEqual(await down.json(), { providers: [{ provider: "google", outcome: "failed" }] });
      assert.equal(calls.length, 1);
      assert.deepEqual((await stored("google-two")).filter(Boolean), []);

      // The legacy provider-wide endpoint goes through the same path.
      reply = () => new Response(null, { status: 200 });
      await link(person, "google", "google-legacy", { refresh: "1//refresh-legacy" });
      calls.length = 0;
      const legacy = await post("/api/v1/google/revoke", {}, person);
      assert.equal(legacy.status, 200);
      // Provider-wide: the account connected just now is withdrawn; the rows
      // disconnected above hold nothing any more.
      assert.equal(outcomes((await legacy.json()).providers).filter((entry) => entry === "google:withdrawn").length, 1);
      assert.deepEqual(tokensSent(), ["oauth2.googleapis.com 1//refresh-legacy"]);
    }

    // ── 6. Connected again before Google was asked: the grant stays ────────
    {
      const person = await makeUser();
      watch = "";
      await link(person, "credential", person);
      await link(person, "google", "google-again", { refresh: "1//refresh-old", access: "ya29.access-old" });
      // Google no longer knows the old refresh token. While that answer is on
      // its way, the person connects the same Google account again.
      reply = async (call) => {
        if (call.body.get("token") === "1//refresh-old") {
          await db.update(account).set({ refreshToken: "1//refresh-new" }).where(eq(account.accountId, "google-again"));
          return Response.json({ error: "invalid_token" }, { status: 400 });
        }
        return new Response(null, { status: 200 });
      };
      calls.length = 0;
      const response = await post("/api/v1/connections/disconnect", { provider: "google", accountId: "google-again" }, person);
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { providers: [{ provider: "google", outcome: "reconnected" }] });
      // The live access token was not sent: it would have ended the new connection.
      assert.deepEqual(tokensSent(), ["oauth2.googleapis.com 1//refresh-old"]);
    }

    // ── 7. Nothing is sent after the limit ────────────────────────────────
    {
      const person = await makeUser();
      watch = person;
      await link(person, "google", "google-slow", { refresh: "1//refresh-slow", access: "ya29.access-slow" });
      const started = Date.now();
      const aborted: number[] = [];
      // The first answer takes 4.5 s; the second call never answers. Without
      // the shared limit it would be given a fresh 5 s and run until 9.5 s.
      reply = (call, signal) =>
        new Promise((resolve, reject) => {
          let open = true;
          signal?.addEventListener(
            "abort",
            () => {
              // A request that was already answered has nothing left to abort.
              if (open) aborted.push(Date.now() - started);
              reject(signal.reason);
            },
            { once: true },
          );
          if (call.body.get("token") === "1//refresh-slow") {
            setTimeout(() => {
              open = false;
              resolve(Response.json({ error: "invalid_token" }, { status: 400 }));
            }, 4_500);
          }
        });
      calls.length = 0;
      const response = await confirm(await deletionToken(person));
      const waited = Date.now() - started;
      assert.equal(response.status, 200);
      // Cut off before it was complete, so it is not reported as done.
      assert.deepEqual(outcomes((await response.json()).providers), ["google:failed"]);
      assert.equal(calls.length, 2);
      assert.equal(aborted.length, 1, "the open request is aborted, not left running");
      assert.ok(aborted[0] < 8_400, `aborted after ${aborted[0]} ms`);
      assert.ok(waited < 8_600, `answered after ${waited} ms`);
    }

    // ── 8. Native Sign in with Apple: the code becomes a revocable grant ──
    {
      const person = await makeUser();
      watch = "";
      await link(person, "credential", person);
      // What the native sign-in leaves: an identity token, nothing to revoke.
      await link(person, "apple", "apple-subject-1", { id: "apple.identity.token" });
      const authorize = (code: unknown, userId = person) => post("/api/v1/users/apple/authorization", { code }, userId);
      const storedToken = async () =>
        (await db.select().from(account).where(eq(account.accountId, "apple-subject-1")))[0]!.refreshToken;
      const before = records.length;

      // Apple refuses the code (used twice, or older than five minutes), or is
      // unreachable: the answer is still 200 and nothing is stored.
      exchangeReply = () => Response.json({ error: "invalid_grant" }, { status: 400 });
      const refused = await authorize(secret("code-refused"));
      assert.equal(refused.status, 200);
      assert.deepEqual(await refused.json(), { stored: false });
      exchangeReply = () => {
        throw new Error("network down");
      };
      assert.deepEqual(await (await authorize(secret("code-unreachable"))).json(), { stored: false });
      // A code for some other Apple account is not attached to this user. Apple
      // has issued a grant for it all the same, so that grant is revoked at once.
      reply = () => new Response(null, { status: 200 });
      calls.length = 0;
      exchangeReply = () => Response.json({ refresh_token: secret("apple-refresh-foreign"), id_token: fakeIdToken("someone-else") });
      assert.deepEqual(await (await authorize(secret("code-foreign"))).json(), { stored: false });
      assert.equal(await storedToken(), null);
      assert.deepEqual(
        calls.map((call) => `${call.body.get("client_id")} ${call.body.get("token")}`),
        [`${BUNDLE_ID} apple-refresh-foreign`],
      );
      // The same for a token Apple issued to another client or that is not Apple's.
      for (const idToken of [fakeIdToken("apple-subject-1", "some.other.app"), fakeIdToken("apple-subject-1", BUNDLE_ID, "https://evil.example")]) {
        calls.length = 0;
        exchangeReply = () => Response.json({ refresh_token: "apple-refresh-misissued", id_token: idToken });
        assert.deepEqual(await (await authorize("code-misissued")).json(), { stored: false });
        assert.equal(await storedToken(), null);
        assert.equal(calls.length, 1);
      }
      // A user without an Apple account has nothing to attach it to.
      const other = await makeUser();
      assert.deepEqual(await (await authorize("code-no-row", other)).json(), { stored: false });
      // No code at all is a bad request.
      assert.equal((await authorize(undefined)).status, 400);

      // The exchange as Apple documents it for the native app.
      exchanges.length = 0;
      const nativeRefresh = secret("apple-refresh-native");
      exchangeReply = () => Response.json({ access_token: "a", refresh_token: nativeRefresh, id_token: fakeIdToken("apple-subject-1") });
      const stored = await authorize(secret("code-good"));
      assert.deepEqual(await stored.json(), { stored: true });
      assert.equal(exchanges.length, 1);
      assert.equal(exchanges[0]!.get("grant_type"), "authorization_code");
      assert.equal(exchanges[0]!.get("code"), "code-good");
      assert.equal(exchanges[0]!.get("client_id"), BUNDLE_ID);
      assert.equal(jwtPayload(exchanges[0]!.get("client_secret")!).sub, BUNDLE_ID);
      // Kept encrypted, like the other providers' tokens.
      const atRest = await storedToken();
      assert.ok(atRest && atRest !== nativeRefresh && !atRest.includes(nativeRefresh));
      assert.equal(await decryptToken(atRest), nativeRefresh);
      // Neither a code nor a token in any log record; the outcome is there.
      const logged = records.slice(before);
      assert.equal(logged.filter((record) => record.includes("apple.authorization_code")).length, 7);
      for (const record of logged) {
        // The request log names the signed-in user, as for every route; this route's own record does not.
        const own = record.includes("apple.authorization_code");
        for (const needle of ["code-refused", "code-unreachable", "code-foreign", "code-good", nativeRefresh, "apple-refresh-foreign", ...(own ? [person] : [])]) {
          assert.ok(!record.includes(needle), `"${needle}" leaked into: ${record.slice(0, 200)}`);
        }
      }

      // Deleting the account now ends the grant at Apple.
      watch = person;
      reply = () => new Response(null, { status: 200 });
      calls.length = 0;
      const response = await confirm(await deletionToken(person));
      assert.deepEqual(outcomes((await response.json()).providers), ["apple:withdrawn"]);
      // Only as the client that issued it: the row carries the note.
      assert.deepEqual(
        calls.map((call) => `${call.body.get("client_id")} ${call.body.get("token")} ${call.userRowsLeft}`),
        [`${BUNDLE_ID} ${nativeRefresh} 0`],
      );
    }

    // ── 9. Apple tokens without a usable note are sent as every client ────
    {
      watch = "";
      const refusesServicesId: Reply = (call) =>
        call.body.get("client_id") === SERVICES_ID
          ? Response.json({ error: "invalid_client" }, { status: 400 })
          : new Response(null, { status: 200 });

      // A browser-flow row has no note. If Apple refuses the first client, the
      // second is still asked, and one acceptance is enough.
      const browser = await makeUser();
      await link(browser, "apple", "apple-browser", { refresh: "apple-refresh-browser" });
      reply = refusesServicesId;
      calls.length = 0;
      const first = await confirm(await deletionToken(browser));
      assert.deepEqual(outcomes((await first.json()).providers), ["apple:withdrawn"]);
      assert.deepEqual(calls.map((call) => call.body.get("client_id")), [SERVICES_ID, BUNDLE_ID]);

      // The same when the first client cannot be reached at all.
      const flaky = await makeUser();
      await link(flaky, "apple", "apple-flaky", { refresh: "apple-refresh-flaky" });
      reply = (call) => {
        if (call.body.get("client_id") === SERVICES_ID) throw new Error("network down");
        return new Response(null, { status: 200 });
      };
      calls.length = 0;
      const second = await confirm(await deletionToken(flaky));
      assert.deepEqual(outcomes((await second.json()).providers), ["apple:withdrawn"]);
      assert.equal(calls.length, 2);

      // Refused by every client: failed.
      const refusedUser = await makeUser();
      await link(refusedUser, "apple", "apple-refused", { refresh: "apple-refresh-refused" });
      reply = () => Response.json({ error: "invalid_client" }, { status: 400 });
      calls.length = 0;
      const third = await confirm(await deletionToken(refusedUser));
      assert.deepEqual(outcomes((await third.json()).providers), ["apple:failed"]);
      assert.equal(calls.length, 2);

      // A note about an earlier token says nothing about the one stored now
      // (the browser flow replaced it), so again every client is asked.
      const { tokenIssuerNote } = await import("../provider_access");
      const stale = await makeUser();
      await link(stale, "apple", "apple-stale", { refresh: "apple-refresh-from-browser" });
      await db.update(account)
        .set({ refreshTokenIssuedTo: tokenIssuerNote(BUNDLE_ID, "apple-refresh-from-the-app-earlier") })
        .where(eq(account.accountId, "apple-stale"));
      reply = () => new Response(null, { status: 200 });
      calls.length = 0;
      await confirm(await deletionToken(stale));
      assert.deepEqual(calls.map((call) => call.body.get("client_id")), [SERVICES_ID, BUNDLE_ID]);

      // The proof of an address deletes the rows while the user stays. The note
      // goes with the token, so only the client that issued it is asked.
      const { proveUserAddress } = await import("@musubi/db");
      const { withdrawRemovedProviderAccounts } = await import("../provider_access");
      const proving = await makeUser();
      await link(proving, "apple", "apple-proving", { refresh: "apple-refresh-proving" });
      await db.update(account)
        .set({ refreshTokenIssuedTo: tokenIssuerNote(BUNDLE_ID, "apple-refresh-proving") })
        .where(eq(account.accountId, "apple-proving"));
      calls.length = 0;
      const { removedAccounts } = await proveUserAddress(proving, 60);
      const sink = logger.sink;
      const outcome = new Promise<unknown>((resolve) => {
        logger.sink = (level, message, fields) => {
          sink?.(level, message, fields);
          if (message === "provider_access.withdrawal" || message === "provider_access.collect_failed") resolve(fields?.outcome);
        };
      });
      withdrawRemovedProviderAccounts(removedAccounts);
      assert.equal(await outcome, "withdrawn");
      logger.sink = sink;
      assert.deepEqual(calls.map((call) => call.body.get("client_id")), [BUNDLE_ID]);
    }
  } finally {
    globalThis.fetch = realFetch;
    logger.sink = undefined;
    server.close();
    await db.delete(user).where(inArray(user.id, users));
  }
  console.log(
    "provider access: withdrawn on deletion (both routes) and on disconnect, after the data is gone, bounded, shared grants kept, nothing leaked OK",
  );
}

void main().then(
  () => process.exit(0),
  (error) => {
    console.error(error);
    process.exit(1);
  },
);
