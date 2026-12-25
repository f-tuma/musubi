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
process.env.APPLE_CLIENT_ID = "dev.frgtn.musubi";
process.env.APPLE_PRIVATE_KEY = generateKeyPairSync("ec", { namedCurve: "P-256" })
  .privateKey.export({ format: "pem", type: "pkcs8" })
  .toString();

const GOOGLE = "https://oauth2.googleapis.com/revoke";
const APPLE = "https://appleid.apple.com/auth/revoke";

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
  let watch = "";
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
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
        "appleid.apple.com apple-refresh-web",
        // Decrypted, and sent once although two rows hold a token for it.
        `oauth2.googleapis.com ${googleRefresh}`,
        // The stale refresh token, then the access token that was still live.
        "oauth2.googleapis.com 1//refresh-B-stale",
        "oauth2.googleapis.com ya29.access-B",
      ]);
      // The data was gone before any provider was asked.
      assert.deepEqual(calls.map((call) => call.userRowsLeft), [0, 0, 0, 0]);
      const apple = calls.find((call) => call.url === APPLE)!;
      assert.equal(apple.body.get("client_id"), SERVICES_ID);
      assert.equal(apple.body.get("client_secret")!.split(".").length, 3, "a signed JWT");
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

    // ── 2b. Tokens the configured secret does not open are never sent ─────
    {
      const person = await makeUser();
      watch = person;
      const underOldSecret = async (value: string) => {
        const restored = ctx.secretConfig;
        ctx.secretConfig = "an-older-secret-0123456789-abcdefgh"; // gitleaks:allow -- test secret
        try {
          return await encryptToken(secret(value));
        } finally {
          ctx.secretConfig = restored;
        }
      };
      await link(person, "google", "google-unread", { refresh: await underOldSecret("1//refresh-unread") });
      await link(person, "google", "google-part", { refresh: await underOldSecret("1//refresh-part"), access: await encryptToken(secret("ya29.part")) });
      await link(person, "apple", "apple-unread", { refresh: await underOldSecret("apple-unread") });
      await link(person, "google", "google-read", { refresh: await encryptToken(secret("1//refresh-read")) });
      reply = () => new Response(null, { status: 200 });
      calls.length = 0;
      const response = await confirm(await deletionToken(person));
      assert.equal(response.status, 200);
      assert.deepEqual(outcomes((await response.json()).providers),
        ["apple:failed", "google:failed", "google:withdrawn", "google:withdrawn"]);
      assert.deepEqual(tokensSent().sort(), ["oauth2.googleapis.com 1//refresh-read", "oauth2.googleapis.com ya29.part"]);
      assert.deepEqual(await db.select().from(user).where(eq(user.id, person)), []);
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
