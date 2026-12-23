import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { createRequire } from "node:module";
import { makeSignature } from "better-auth/crypto";
import { eq, inArray } from "drizzle-orm";

// The real auth factory, its routes and PostgreSQL. Only what lies outside the
// server is replaced: the providers' HTTP endpoints (signing keys and code
// exchange) and the mail transport.

export type Provider = "microsoft" | "google" | "apple";
export type Claims = Record<string, unknown>;
type Cookies = Map<string, string>;

export const ORIGIN = "http://localhost:7531";
export const CALLBACK = `${ORIGIN}/done`;
const TENANT = "11111111-2222-4333-8444-555555555555";
const CLIENT_IDS: Record<Provider, string> = {
  microsoft: "microsoft-test-client",
  google: "google-test-client",
  apple: "apple.test.bundle",
};
const ISSUERS: Record<Provider, string> = {
  microsoft: `https://login.microsoftonline.com/${TENANT}/v2.0`,
  google: "https://accounts.google.com",
  apple: "https://appleid.apple.com",
};
const KEY_URLS = new Set([
  "https://login.microsoftonline.com/common/discovery/v2.0/keys",
  "https://www.googleapis.com/oauth2/v3/certs",
  "https://appleid.apple.com/auth/keys",
]);
const TOKEN_URLS = new Set([
  "https://login.microsoftonline.com/common/oauth2/v2.0/token",
  "https://oauth2.googleapis.com/token",
  "https://appleid.apple.com/auth/token",
]);

/** The real server parts under test, with test provider settings and signing keys. */
export async function setUp() {
  assert.equal(process.env.ENVIRONMENT, "test", "Refusing to run outside a test database");
  const applePrivateKey = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey
    .export({ type: "pkcs8", format: "pem" }).toString();
  Object.assign(process.env, {
    MICROSOFT_CLIENT_ID: CLIENT_IDS.microsoft,
    MICROSOFT_CLIENT_SECRET: "secret",
    MICROSOFT_TENANT_ID: "common",
    GOOGLE_WEB_CLIENT_ID: CLIENT_IDS.google,
    GOOGLE_CLIENT_SECRET: "secret",
    APPLE_CLIENT_ID: CLIENT_IDS.apple,
    APPLE_SERVICES_ID: "apple.test.services",
    APPLE_TEAM_ID: "TEAMID1234",
    APPLE_KEY_ID: "KEYID12345",
    APPLE_PRIVATE_KEY: applePrivateKey,
    SMTP_HOST: "mail.example.test",
    SMTP_PORT: "587",
    SMTP_FROM: "musubi@example.test",
  });
  const mails: { to: string; subject: string; html: string }[] = [];
  const nodemailer = createRequire(new URL("../../../../packages/emails/package.json", import.meta.url))("nodemailer");
  nodemailer.createTransport = () => ({ sendMail: async (mail: (typeof mails)[number]) => { mails.push(mail); return {}; } });
  // Loaded after the settings above: configuration is read once, at import.
  const { auth } = await import("@musubi/auth");
  const tables = await import("@musubi/db");
  const { account, db, session, user } = tables;
  const ctx = await auth.$context;

  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwks = { keys: [{ ...publicKey.export({ format: "jwk" }), kid: "test-key", alg: "RS256", use: "sig" }] };
  const codes = new Map<string, string>();
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    if (KEY_URLS.has(request.url)) return Response.json(jwks);
    if (TOKEN_URLS.has(request.url)) {
      const idToken = codes.get(new URLSearchParams(await request.text()).get("code") ?? "");
      assert.ok(idToken, "unknown authorization code");
      return Response.json({
        access_token: "access", refresh_token: "refresh", id_token: idToken,
        token_type: "Bearer", expires_in: 3600, scope: "openid Calendars.ReadWrite",
      });
    }
    if (request.url.startsWith("https://graph.microsoft.com/v1.0/me/photos/")) return new Response(null, { status: 404 });
    throw new Error(`Unexpected request to ${request.url}`);
  };

  const userIDs: string[] = [];
  const newAddress = () => `person-${randomUUID()}@example.test`;
  async function makeUser(emailVerified = true, email = newAddress()) {
    const id = `social-link-${randomUUID()}`;
    userIDs.push(id);
    await db.insert(user).values({ id, name: id, email, emailVerified });
    return { id, email };
  }
  function idToken(provider: Provider, claims: Claims, subject: string = randomUUID()) {
    const issuedAt = Math.floor(Date.now() / 1000);
    const encode = (value: Claims) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const unsigned = `${encode({ alg: "RS256", kid: "test-key" })}.${encode({
      sub: subject, name: "Provider person", iss: ISSUERS[provider], aud: CLIENT_IDS[provider],
      iat: issuedAt, exp: issuedAt + 600, ...(provider === "microsoft" && { oid: subject, tid: TENANT }), ...claims,
    })}`;
    return `${unsigned}.${sign("RSA-SHA256", Buffer.from(unsigned), privateKey).toString("base64url")}`;
  }
  type Send = { body?: unknown; bearer?: string; cookies?: Cookies; headers?: Record<string, string> };
  async function send(path: string, { body, bearer, cookies, headers = { origin: ORIGIN } }: Send = {}) {
    const response = await auth.handler(new Request(new URL(path, ORIGIN), {
      method: body === undefined ? "GET" : "POST",
      headers: {
        ...headers,
        ...(body !== undefined && { "content-type": "application/json" }),
        ...(bearer && { authorization: `Bearer ${bearer}` }),
        ...(cookies?.size && { cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join("; ") }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    }));
    for (const line of response.headers.getSetCookie()) {
      const [, name, value] = /^([^=]+)=([^;]*)/.exec(line)!;
      if (!value || /max-age=0\b/i.test(line)) cookies?.delete(name);
      else cookies?.set(name, value);
    }
    return response;
  }
  const post = (path: string, body: unknown, bearer?: string) => send(`/api/auth${path}`, { body, bearer });
  /** The cookie of a browser that is signed in with this session. */
  async function sessionCookie(token: string): Promise<[string, string]> {
    return [ctx.authCookies.sessionToken.name, encodeURIComponent(`${token}.${await makeSignature(token, ctx.secret)}`)];
  }
  /** Starts a browser round trip; the state waits in the provider's address and in the browser's cookies. */
  async function start(path: string, provider: Provider, extra: Claims = {}, bearer?: string) {
    const cookies: Cookies = new Map(bearer ? [await sessionCookie(bearer)] : []);
    const response = await send(`/api/auth${path}`, { body: { provider, callbackURL: CALLBACK, errorCallbackURL: `${ORIGIN}/failed`, ...extra }, cookies });
    assert.equal(response.status, 200, await response.clone().text());
    const { url } = await response.json() as { url: string };
    return { state: new URL(url).searchParams.get("state")!, cookies };
  }
  /** The provider sends the browser back. Returns where it lands. */
  async function comeBack(provider: Provider, token: string, { state, cookies }: Awaited<ReturnType<typeof start>>) {
    const code = randomUUID();
    codes.set(code, token);
    const landed = await send(`/api/auth/callback/${provider}?${new URLSearchParams({ code, state })}`, { cookies });
    assert.equal(landed.status, 302);
    return landed.headers.get("location")!;
  }
  async function roundTrip(path: string, provider: Provider, token: string, extra: Claims = {}, bearer?: string) {
    return comeBack(provider, token, await start(path, provider, extra, bearer));
  }
  const linked = async (id: string) => (await accountsOf(id)).map((row) => row.providerId);
  const sessions = async (id: string) => (await db.select().from(session).where(eq(session.userId, id))).length;
  async function assertUntouched(id: string) {
    const [accounts, issued] = [await linked(id), await sessions(id)];
    assert.ok(!accounts.length && !issued, `attached accounts: [${accounts}], sessions issued: ${issued}`);
  }
  async function cleanUp() {
    globalThis.fetch = realFetch;
    await db.delete(user).where(inArray(user.id, userIDs));
  }
  /** Takes a user created by the server into the clean-up. */
  async function findUser(email: string) {
    const [row] = await db.select().from(user).where(eq(user.email, email));
    if (row) userIDs.push(row.id);
    return row;
  }
  function mailTo(address: string, subject: RegExp) {
    const mail = mails.filter((sent) => sent.to === address && subject.test(sent.subject)).pop();
    assert.ok(mail, `no mail for ${subject}`);
    return mail;
  }
  /** The link a person would click: same address, opened without a session unless cookies are given. */
  function linkIn(html: string, path: string) {
    const link = [...html.matchAll(/href="([^"]+)"/g)].map(([, href]) => href.replace(/&amp;/g, "&")).find((href) => href.includes(path));
    assert.ok(link, `no ${path} link`);
    return new URL(link);
  }
  const newSession = async (id: string) => (await ctx.internalAdapter.createSession(id)).token;
  const accountsOf = (id: string) => db.select().from(account).where(eq(account.userId, id));
  return {
    newAddress, makeUser, findUser, idToken, send, post, start, comeBack, roundTrip, linked, sessions, assertUntouched,
    cleanUp, newSession, sessionCookie, accountsOf, mails, mailTo, linkIn, db, tables, secret: ctx.secret,
  };
}

/** Status and body of every refused provider sign-in by id token. */
export const REFUSAL = [403, {
  code: "account_not_linked",
  message: "Sign in or sign up another way, then connect this account in settings.",
}];

export function assertRefused(location: string) {
  const url = new URL(location);
  assert.equal(`${url.origin}${url.pathname}`, `${ORIGIN}/failed`);
  assert.equal(url.searchParams.get("error"), "account_not_linked");
}

/** Runs every check, reports each, and fails at the end if any did. */
export function checks() {
  let failures = 0;
  // A check that waits for something nothing will ever do leaves Node with no
  // work, and it would end with code 0 without running the checks after it.
  let finished = false;
  process.on("exit", (code) => {
    if (code !== 0 || finished) return;
    console.error("FAIL the test ended before its last check: one of them waited for something that never happened");
    process.exitCode = 1;
  });
  return {
    async check(label: string, run: () => Promise<void>) {
      try { await run(); console.log(`ok   ${label}`); }
      catch (error) { failures += 1; console.log(`FAIL ${label}: ${(error as Error).message.split("\n").slice(0, 6).join(" | ")}`); }
    },
    finish(name: string) {
      finished = true;
      if (failures) throw new Error(`${failures} ${name} check(s) failed`);
      console.log(`${name} integration: OK`);
    },
  };
}
