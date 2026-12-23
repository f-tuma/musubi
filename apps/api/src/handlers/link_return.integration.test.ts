// Connecting a provider account, from both ends: which browser or app may
// finish it, and how the released apps do. The requests of the apps are the ones
// that versions 0.2.0 and 0.2.23 send.
// Real Better Auth routes, API handler and PostgreSQL; the providers are
// replaced at `fetch`.
//
// Run: ENVIRONMENT=test DATABASE_URL=... tsx src/handlers/link_return.integration.test.ts
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { createEmailVerificationToken } from "better-auth/api";
import { hashPassword } from "better-auth/crypto";
import { eq, like } from "drizzle-orm";
import express from "express";
import { CLIENT_VERSION_HEADER } from "@musubi/types";
import { CALLBACK, checks, ORIGIN, setUp, type Provider } from "./social_account.fixture";

const APP_RETURNS = ["musubi:///(tabs)", "musubi:///onboarding/sync"];
const APP_VERSIONS = ["0.2.0", "0.2.23"];
const PROVIDERS: Provider[] = ["google", "microsoft", "apple"];
type Jar = Map<string, string>;
type Person = { id: string; email: string };

async function main() {
  const printed: string[] = [];
  for (const stream of [process.stdout, process.stderr]) {
    const write = stream.write.bind(stream) as (...args: unknown[]) => boolean;
    stream.write = ((...args: unknown[]) => { printed.push(String(args[0])); return write(...args); }) as typeof stream.write;
  }
  const networkFetch = globalThis.fetch;
  const server = await setUp();
  const { makeUser, newSession, sessionCookie, idToken, send, start, linked, accountsOf, cleanUp, db, tables: t } = server;
  const { check, finish } = checks();
  const { handlerSyncConnections } = await import("./connections");
  const { requireAuth } = await import("../middleware/require_auth");
  const { middlewareErrorHandler } = await import("../middleware/error_handler");

  // Counts the codes given to a provider; its calendars are empty.
  let exchanged = 0;
  const providerFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const { hostname, pathname } = new URL(input instanceof Request ? input.url : String(input));
    if (pathname.endsWith("/token")) exchanged += 1;
    if (hostname === "www.googleapis.com" && pathname.startsWith("/calendar/")) return Response.json({ items: [] });
    if (hostname === "graph.microsoft.com" && !pathname.includes("/photos/")) return Response.json({ value: [] });
    return providerFetch(input, init);
  };

  const app = express();
  app.use(express.json());
  app.post("/api/v1/users/connections/sync", requireAuth, handlerSyncConnections);
  app.use(middlewareErrorHandler);
  const api = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => api.once("listening", resolve));
  const syncURL = `http://127.0.0.1:${(api.address() as AddressInfo).port}/api/v1/users/connections/sync`;

  const cookieHeader = (jar: Jar) => [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
  const appHeaders = (jar: Jar) => ({ cookie: cookieHeader(jar), "expo-origin": "musubi://", "x-skip-oauth-proxy": "true" });
  const signedIn = async (person: Person): Promise<Jar> => new Map([await sessionCookie(await newSession(person.id))]);

  /** What the app does with the address its browser ended at. */
  function takeCookies(jar: Jar, landed: string) {
    const cookie = new URL(landed).searchParams.get("cookie");
    if (!cookie) return;
    const [, name, value] = /^([^=]+)=([^;]*)/.exec(cookie)!;
    jar.set(name, value);
  }
  /** The app asks for the address of the provider's page. */
  async function appStarts(jar: Jar, provider: Provider, callbackURL = APP_RETURNS[0]) {
    const response = await send("/api/auth/link-social", {
      headers: appHeaders(jar), body: { provider, scopes: ["https://www.googleapis.com/auth/calendar.events"], callbackURL },
    });
    assert.equal(response.status, 200, await response.clone().text());
    return (await response.json() as { url: string }).url;
  }
  /** A browser opens that page through the server, as the app has it do. */
  async function throughProxy(authorizationURL: string, browser: Jar = new Map()) {
    const response = await send(`/api/auth/expo-authorization-proxy?${new URLSearchParams({ authorizationURL })}`, { cookies: browser, headers: {} });
    assert.equal(response.status, 302, await response.clone().text());
    assert.equal(response.headers.get("location"), authorizationURL);
    return { state: new URL(authorizationURL).searchParams.get("state")!, cookies: browser };
  }
  const sync = (jar: Jar, { version = "0.2.23", provider = "google" as Provider | null, headers = {} as Record<string, string> } = {}) => networkFetch(syncURL, {
    method: "POST",
    headers: { ...appHeaders(jar), "content-type": "application/json", [CLIENT_VERSION_HEADER]: version, ...headers },
    body: JSON.stringify(provider ? { provider } : {}),
  });
  async function notConnected(response: Response) {
    const text = await response.text();
    assert.equal(response.status, 400, text);
    assert.match(text, /not connected/);
  }
  const token = (provider: Provider, email: string, subject?: string) => idToken(provider, { email, email_verified: true }, subject);
  const keptFor = (person: Person) => db.select().from(t.verification).where(eq(t.verification.identifier, `link-return:${person.id}`));
  /** An app that connected an account and has not collected it yet. */
  async function waiting(person: Person, provider: Provider = "google", jar?: Jar) {
    const phone = jar ?? await signedIn(person);
    const landed = await server.comeBack(provider, token(provider, server.newAddress()), await throughProxy(await appStarts(phone, provider)));
    takeCookies(phone, landed);
    return { phone, landed };
  }

  try {
    for (const provider of PROVIDERS) for (const confirmed of [false, true]) {
      const kind = `${provider}, ${confirmed ? "confirmed" : "unconfirmed"} account`;
      for (const browserOf of ["nobody", "somebody else"]) {
        const visitor = async () => browserOf === "nobody" ? new Map<string, string>() : signedIn(await makeUser());

        await check(`${kind}: started on the web, finished in a browser of ${browserOf}: refused, no code is used`, async () => {
          const starter = await makeUser(confirmed);
          const url = await appStarts(await signedIn(starter), provider, CALLBACK);
          const before = exchanged;
          const landed = new URL(await server.comeBack(provider, token(provider, starter.email), await throughProxy(url, await visitor())));
          assert.equal(landed.searchParams.get("error"), "link_session_required");
          assert.deepEqual([await linked(starter.id), exchanged - before, await keptFor(starter)], [[], 0, []]);
        });

        for (const address of APP_RETURNS) {
          await check(`${kind}: started for ${address}, finished in a browser of ${browserOf}: connects nothing until the starter's app collects it`, async () => {
            const [starter, other] = [await makeUser(confirmed), await makeUser()];
            const url = await appStarts(await signedIn(starter), provider, address);
            const before = exchanged;
            const landed = await server.comeBack(provider, token(provider, starter.email), await throughProxy(url, await visitor()));
            assert.ok(landed.startsWith(`${address}?cookie=`), landed);
            const stranger = await signedIn(other);
            takeCookies(stranger, landed);
            await notConnected(await sync(stranger));
            stranger.delete([...stranger.keys()][0]);
            assert.equal((await sync(stranger)).status, 401);
            assert.deepEqual([await linked(starter.id), await linked(other.id), exchanged - before], [[], [], 0]);
          });
        }
      }

      await check(`${kind}: a browser without the state cookie: refused`, async () => {
        const starter = await makeUser(confirmed);
        const state = new URL(await appStarts(await signedIn(starter), provider)).searchParams.get("state")!;
        const landed = await server.comeBack(provider, token(provider, starter.email), { state, cookies: new Map() });
        assert.equal(new URL(landed).searchParams.get("error"), "link_session_required");
        assert.deepEqual([await linked(starter.id), await keptFor(starter)], [[], []]);
      });

      await check(`${kind}: connected on the web, then a second one, then a cancelled one`, async () => {
        const person = await makeUser(confirmed);
        const bearer = await newSession(person.id);
        for (let count = 1; count <= 2; count += 1) {
          assert.equal(await server.roundTrip("/link-social", provider, token(provider, server.newAddress()), {}, bearer), CALLBACK);
          assert.equal((await linked(person.id)).length, count);
        }
        const { state, cookies } = await start("/link-social", provider, {}, bearer);
        const cancelled = await send(`/api/auth/callback/${provider}?${new URLSearchParams({ error: "access_denied", state })}`, { cookies });
        assert.equal(cancelled.headers.get("location"), `${ORIGIN}/failed?error=access_denied`);
        assert.equal((await linked(person.id)).length, 2);
      });
    }

    // One person makes an account with another person's address and hands out the
    // provider's page. The other person opens it, and signs in with the provider.
    const PASSWORD = "chosen-by-the-first-1";
    const signInWith = async (provider: Provider, email: string, subject: string) => {
      const response = await send("/api/auth/sign-in/social", { body: { provider, idToken: { token: token(provider, email, subject) } } });
      return { status: response.status, user: response.ok ? (await response.json() as { user: Person }).user.id : null };
    };
    for (const provider of PROVIDERS) for (const confirmed of [false, true]) for (const callbackURL of [CALLBACK, ...APP_RETURNS]) {
      await check(`${provider}, ${confirmed ? "confirmed" : "unconfirmed"} account, back to ${callbackURL}: nobody ends up in an account that another person can open`, async () => {
        const second = { email: server.newAddress(), subject: randomUUID() };
        // An address the first person confirmed is their own.
        const first = await makeUser(confirmed, confirmed ? undefined : second.email);
        await db.insert(t.account).values({ id: randomUUID(), userId: first.id, providerId: "credential", accountId: first.id, password: await hashPassword(PASSWORD) });
        const phone = await signedIn(first);
        const own = randomUUID();
        const bearer = await newSession(first.id);
        assert.equal(await server.roundTrip("/link-social", provider, token(provider, server.newAddress(), own), {}, bearer), CALLBACK);
        await server.comeBack(provider, token(provider, second.email, second.subject), await throughProxy(await appStarts(phone, provider, callbackURL)));
        // The first person's app syncs, without the claim that only the second person's device got.
        // Apple has no calendar to sync.
        assert.equal((await sync(phone, { provider })).status, provider === "apple" ? 400 : 200);
        assert.deepEqual((await accountsOf(first.id)).filter((row) => row.accountId === second.subject), []);
        const { user } = await signInWith(provider, second.email, second.subject);
        await server.findUser(second.email);
        assert.notEqual(user, first.id);
      });
      if (confirmed || callbackURL !== CALLBACK) continue;
      await check(`${provider}: connected by another person's session before, the account belongs to whoever the provider confirms`, async () => {
        const second = { email: server.newAddress(), subject: randomUUID() };
        const account = await makeUser(false, second.email);
        await db.insert(t.account).values([
          { id: randomUUID(), userId: account.id, providerId: "credential", accountId: account.id, password: await hashPassword(PASSWORD) },
          { id: randomUUID(), userId: account.id, providerId: provider, accountId: second.subject },
        ]);
        const own = { email: server.newAddress(), subject: randomUUID() };
        const bearer = await newSession(account.id);
        assert.equal(await server.roundTrip("/link-social", provider, token(provider, own.email, own.subject), {}, bearer), CALLBACK);
        assert.deepEqual(await signInWith(provider, second.email, second.subject), { status: 200, user: account.id });
        assert.equal((await send("/api/auth/sign-in/email", { body: { email: second.email, password: PASSWORD } })).status, 401);
        assert.equal(await (await send("/api/auth/get-session", { bearer })).json(), null);
        const { user } = await signInWith(provider, own.email, own.subject);
        await server.findUser(own.email);
        assert.notEqual(user, account.id);
        assert.deepEqual(await signInWith(provider, second.email, second.subject), { status: 200, user: account.id });
      });
    }

    for (const version of APP_VERSIONS) for (const provider of ["google", "microsoft"] as const) for (const confirmed of [false, true]) {
      await check(`app ${version}, ${provider}, ${confirmed ? "confirmed" : "unconfirmed"} account: connected, then a second one, then a cancelled one`, async () => {
        const person = await makeUser(confirmed);
        const phone = await signedIn(person);
        for (const [index, address] of APP_RETURNS.entries()) {
          takeCookies(phone, await server.comeBack(provider, token(provider, server.newAddress()), await throughProxy(await appStarts(phone, provider, address))));
          const answer = await sync(phone, { version, provider });
          assert.equal(answer.status, 200, await answer.text());
          assert.match(answer.headers.get("set-cookie") ?? "", /link_return=; Max-Age=0/, "the app forgets the claim");
          assert.equal((await linked(person.id)).length, index + 1);
        }
        const { state, cookies } = await throughProxy(await appStarts(phone, provider));
        const cancelled = await send(`/api/auth/callback/${provider}?${new URLSearchParams({ error: "access_denied", state })}`, { cookies });
        assert.equal(new URL(cancelled.headers.get("location")!).searchParams.get("error"), "access_denied");
        assert.equal((await sync(phone, { version, provider })).status, 200, "a claim that was used does not stop a later sync");
        assert.equal((await linked(person.id)).length, 2);
      });
    }

    await check("a kept return is used once and is unreadable in the database and in the logs", async () => {
      const person = await makeUser();
      const phone = await signedIn(person);
      const { state, cookies } = await throughProxy(await appStarts(phone, "google"));
      const code = `code-${randomUUID()}`;
      const response = await send(`/api/auth/callback/google?${new URLSearchParams({ code, state })}`, { cookies });
      takeCookies(phone, response.headers.get("location")!);
      const claim = [...phone].find(([name]) => name.endsWith("link_return"))![1];
      const [row, ...rest] = await keptFor(person);
      assert.equal(rest.length, 0);
      assert.ok(!row.value.includes(code) && !row.value.includes(claim));
      const left = row.expiresAt.getTime() - Date.now();
      assert.ok(left > 270_000 && left <= 301_000, `kept for ${left} ms`);
      // The provider does not know this code, so the connection fails here.
      await notConnected(await sync(phone));
      assert.match((await keptFor(person))[0].value, /^[0-9a-f]{64}\.$/, "nothing is kept after the first use");
      assert.equal((await sync(phone)).status, 200);
      assert.deepEqual(await linked(person.id), []);
      assert.ok(!printed.some((line) => line.includes(code) || line.includes(claim)), "a secret was logged");
    });
    await check("of two answers for one person only the later one waits", async () => {
      const person = await makeUser();
      const [first, second] = [await waiting(person), await waiting(person)];
      assert.equal((await keptFor(person)).length, 1);
      await notConnected(await sync(first.phone));
      assert.equal((await sync(second.phone)).status, 200);
      assert.equal((await linked(person.id)).length, 1);
    });
    await check("a kept return that expired: not connected", async () => {
      const person = await makeUser();
      const { phone } = await waiting(person);
      await db.update(t.verification).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(t.verification.identifier, `link-return:${person.id}`));
      await notConnected(await sync(phone));
      assert.deepEqual(await linked(person.id), []);
    });
    await check("the session that started it has ended: a new session of the same person does not finish it", async () => {
      const person = await makeUser();
      const { phone } = await waiting(person);
      await db.delete(t.session).where(eq(t.session.userId, person.id));
      const [name, value] = await sessionCookie(await newSession(person.id));
      phone.set(name, value);
      await notConnected(await sync(phone));
      assert.deepEqual(await linked(person.id), []);
    });
    await check("a deleted account leaves no kept return", async () => {
      const person = await makeUser();
      await waiting(person);
      await t.deleteUserWithCalendarRevisions(person.id);
      assert.deepEqual(await keptFor(person), []);
    });
    await check("a provider account of somebody else: the app is told", async () => {
      const [owner, person] = [await makeUser(), await makeUser()];
      const subject = randomUUID();
      await db.insert(t.account).values({ id: randomUUID(), userId: owner.id, providerId: "google", accountId: subject });
      const phone = await signedIn(person);
      takeCookies(phone, await server.comeBack("google", token("google", owner.email, subject), await throughProxy(await appStarts(phone, "google"))));
      const answer = await sync(phone);
      assert.equal(answer.status, 400);
      assert.match(await answer.text(), /already connected to another/);
      assert.deepEqual([await linked(person.id), (await accountsOf(owner.id)).length], [[], 1]);
    });
    await check("an app that authorizes with a bearer token finishes it too", async () => {
      const person = await makeUser();
      const bearer = await newSession(person.id);
      const phone: Jar = new Map([await sessionCookie(bearer)]);
      await waiting(person, "google", phone);
      phone.delete([...phone.keys()][0]);
      const answer = await sync(phone, { headers: { authorization: `Bearer ${bearer}` } });
      assert.equal(answer.status, 200, await answer.text());
      assert.equal((await linked(person.id)).length, 1);
    });

    // A browser can hold a session of the starter that its person did not begin.
    for (const provider of PROVIDERS) for (const callbackURL of [CALLBACK, ...APP_RETURNS]) {
      await check(`${provider}, back to ${callbackURL}: another session of the person who started it finishes nothing`, async () => {
        const starter = await makeUser();
        const [phone, planted] = [await signedIn(starter), await signedIn(starter)];
        const before = exchanged;
        const landed = await server.comeBack(provider, token(provider, server.newAddress()), await throughProxy(await appStarts(phone, provider, callbackURL), planted));
        if (callbackURL === CALLBACK) assert.equal(new URL(landed).searchParams.get("error"), "link_session_required");
        else {
          takeCookies(planted, landed);
          await notConnected(await sync(planted));
        }
        assert.deepEqual([await linked(starter.id), exchanged - before], [[], 0]);
      });
    }
    await check("another session that presents the claim first, or at the same time, does not use it up for the starter", async () => {
      for (const together of [false, true]) {
        const person = await makeUser();
        const { phone, landed } = await waiting(person);
        const other = await signedIn(person);
        takeCookies(other, landed);
        const refused = sync(other);
        if (!together) await notConnected(await refused);
        assert.equal((await sync(phone)).status, 200);
        assert.equal((await linked(person.id)).length, 1);
        await refused;
      }
    });
    await check("a refresh that names no provider goes on without a claim it may not use, forgets it and leaves it to the starter", async () => {
      const person = await makeUser();
      const { phone, landed } = await waiting(person);
      const [again, stranger] = [await signedIn(person), await signedIn(await makeUser())];
      for (const other of [again, stranger]) {
        takeCookies(other, landed);
        for (const version of APP_VERSIONS) {
          const answer = await sync(other, { version, provider: null });
          assert.equal(answer.status, 200, await answer.text());
          assert.match(answer.headers.get("set-cookie") ?? "", /link_return=; Max-Age=0/, "the app forgets the claim");
        }
        await notConnected(await sync(other));
      }
      assert.deepEqual(await linked(person.id), []);
      assert.equal((await sync(phone, { provider: null })).status, 200);
      assert.equal((await linked(person.id)).length, 1, "a refresh of the starter finishes the connection");
    });
    await check("a refresh that uses the claim still says that the connection failed", async () => {
      const person = await makeUser();
      const phone = await signedIn(person);
      const { state, cookies } = await throughProxy(await appStarts(phone, "google"));
      // The provider does not know this code.
      const response = await send(`/api/auth/callback/google?${new URLSearchParams({ code: randomUUID(), state })}`, { cookies });
      takeCookies(phone, response.headers.get("location")!);
      await notConnected(await sync(phone, { provider: null }));
      assert.equal((await sync(phone, { provider: null })).status, 200);
      assert.deepEqual(await linked(person.id), []);
    });
    for (const victimSignedIn of [false, true]) {
      await check(`a confirmation link of another person, opened ${victimSignedIn ? "while signed in" : "without a session"}, does not let their connection finish there`, async () => {
        const [maker, victim] = [await makeUser(false), await makeUser()];
        const browser: Jar = victimSignedIn ? await signedIn(victim) : new Map();
        const link = await createEmailVerificationToken(server.secret, maker.email, undefined, 3600);
        assert.equal((await send(`/api/auth/verify-email?${new URLSearchParams({ token: link, callbackURL: "/" })}`, { cookies: browser, headers: {} })).status, 302);
        const session = await (await send("/api/auth/get-session", { cookies: browser })).json() as { user: Person } | null;
        assert.equal(session?.user.id, victimSignedIn ? victim.id : undefined);
        const subject = randomUUID();
        const landed = await server.comeBack("google", token("google", victim.email, subject), await throughProxy(await appStarts(await signedIn(maker), "google", CALLBACK), browser));
        assert.equal(new URL(landed).searchParams.get("error"), "link_session_required");
        assert.deepEqual(await linked(maker.id), []);
        assert.notEqual((await signInWith("google", victim.email, subject)).user, maker.id);
      });
    }
    await check("a session renewed before the return finishes it, on the web and in the app", async () => {
      const person = await makeUser();
      const bearer = await newSession(person.id);
      const jar: Jar = new Map([await sessionCookie(bearer)]);
      const expiry = async () => (await db.select().from(t.session).where(eq(t.session.token, bearer)))[0].expiresAt.getTime();
      const renew = async () => {
        await db.update(t.session).set({ expiresAt: new Date(Date.now() + 3600_000), updatedAt: new Date(Date.now() - 3 * 86400_000) }).where(eq(t.session.token, bearer));
        const before = await expiry();
        await send("/api/auth/get-session", { cookies: jar });
        assert.ok(await expiry() > before, "the session was not renewed");
      };
      const web = await throughProxy(await appStarts(jar, "google", CALLBACK), jar);
      await renew();
      assert.equal(await server.comeBack("google", token("google", server.newAddress()), web), CALLBACK);
      const app = await throughProxy(await appStarts(jar, "google"));
      await renew();
      takeCookies(jar, await server.comeBack("google", token("google", server.newAddress()), app));
      await renew();
      assert.equal((await sync(jar)).status, 200);
      assert.equal((await linked(person.id)).length, 2);
    });
    for (const callbackURL of [CALLBACK, APP_RETURNS[0]]) {
      await check(`the address a browser came back to (${callbackURL}) cannot be opened again by the person who started it`, async () => {
        const maker = await makeUser();
        const phone = await signedIn(maker);
        const url = await appStarts(phone, "google", callbackURL);
        // The starter's own browser has the state cookie too, from before.
        const own = (await throughProxy(url, new Map(phone))).cookies;
        const { state, cookies } = await throughProxy(url);
        const address = `/api/auth/callback/google?${new URLSearchParams({ code: randomUUID(), state })}`;
        await send(address, { cookies });
        const before = exchanged;
        const replay = await send(address, { cookies: own });
        assert.match(replay.headers.get("location")!, /error=/);
        assert.deepEqual([await linked(maker.id), exchanged - before], [[], 0]);
      });
    }
    await check("a guessed claim does not use up the real one", async () => {
      const person = await makeUser();
      const { phone } = await waiting(person);
      const guess = new Map([...phone].map(([name, value]) => [name, name.endsWith("link_return") ? "x".repeat(43) : value]));
      await notConnected(await sync(guess));
      assert.equal((await sync(phone)).status, 200);
      assert.equal((await linked(person.id)).length, 1);
    });
    await check("a claim presented twice at once connects once", async () => {
      const person = await makeUser();
      const { phone } = await waiting(person);
      const statuses = (await Promise.all([sync(phone), sync(phone)])).map(({ status }) => status);
      assert.ok(statuses.includes(200), String(statuses));
      assert.equal((await linked(person.id)).length, 1);
    });
    await check("a return in the last second of its state leaves the app its full time", async () => {
      const person = await makeUser();
      const phone = await signedIn(person);
      const begun = await throughProxy(await appStarts(phone, "google"));
      const expiresAt = new Date(Date.now() + 1000);
      const [row, ...rest] = await db.select().from(t.verification).where(like(t.verification.identifier, `%${begun.state}%`));
      assert.equal(rest.length, 0);
      await db.update(t.verification).set({ expiresAt, value: JSON.stringify({ ...JSON.parse(row.value), expiresAt: expiresAt.getTime() }) }).where(eq(t.verification.id, row.id));
      const landed = await server.comeBack("google", token("google", server.newAddress()), begun);
      assert.match(new URL(landed).searchParams.get("cookie") ?? "", /Max-Age=300;/);
      takeCookies(phone, landed);
      await new Promise((resolve) => setTimeout(resolve, expiresAt.getTime() - Date.now() + 100));
      assert.equal((await sync(phone)).status, 200);
      assert.equal((await linked(person.id)).length, 1);
    });
    await check("the state cookie lives as long as the state, also from the proxy", async () => {
      const authorizationURL = await appStarts(await signedIn(await makeUser()), "google");
      const response = await send(`/api/auth/expo-authorization-proxy?${new URLSearchParams({ authorizationURL })}`, { headers: {} });
      assert.match(response.headers.getSetCookie().find((line) => line.includes("state=")) ?? "", /Max-Age=600\b/i);
    });

    for (const address of ["musubi:///(tabs)?next=1", "musubi:///settings", "musubi://(tabs)", "musubi:///(tabs)/", "https://musubi.pro/(tabs)"]) {
      await check(`a return to ${address} never carries a claim`, async () => {
        const starter = await makeUser();
        const landed = new URL(await server.comeBack("google", token("google", starter.email), await throughProxy(await appStarts(await signedIn(starter), "google", address))));
        assert.deepEqual([landed.origin, landed.searchParams.get("error"), landed.searchParams.has("cookie")], [ORIGIN, "link_session_required", false]);
        assert.deepEqual(await keptFor(starter), []);
      });
    }

    for (const provider of PROVIDERS) {
      await check(`${provider}: a sign-in begun elsewhere gets no state cookie from the proxy`, async () => {
        const response = await send("/api/auth/sign-in/social", { body: { provider, callbackURL: CALLBACK }, cookies: new Map() });
        const authorizationURL = (await response.json() as { url: string }).url;
        const unknown = new URL(authorizationURL);
        unknown.searchParams.set("state", randomUUID());
        for (const query of [{ authorizationURL }, { authorizationURL: unknown.href }, { authorizationURL, oauthState: "x" }]) {
          const browser: Jar = new Map();
          const refused = await send(`/api/auth/expo-authorization-proxy?${new URLSearchParams(query as Record<string, string>)}`, { cookies: browser, headers: {} });
          assert.deepEqual([refused.status, browser.size], [400, 0]);
        }
      });
    }
  } finally {
    api.close();
    globalThis.fetch = providerFetch;
    await cleanUp();
  }
  finish("link return");
}

void main().then(
  () => process.exit(0),
  (error) => {
    console.error(error);
    process.exit(1);
  },
);
