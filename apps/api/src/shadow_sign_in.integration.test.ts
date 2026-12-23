import "./shadow_sign_in.environment";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { createEmailVerificationToken } from "better-auth/api";
import { toNodeHandler } from "better-auth/node";
import { and, eq, inArray, like } from "drizzle-orm";
import express from "express";
import { auth } from "@musubi/auth";
import { config } from "@musubi/config";
import { account, calendarInvites, calendarMembers, calendars, db, getDuePendingNotifications, memberTokens, queuePendingNotification, session, user } from "@musubi/db";
import { CalendarSchema, CLIENT_VERSION_HEADER, InviteSchema, PRODUCT_VERSION } from "@musubi/types";
import { handlerCreateCalendar, handlerGetCalendar, handlerGetCalendars } from "./handlers/calendars";
import { handlerFederationAccept, handlerFederationRotateToken } from "./handlers/federation";
import { handlerCheckGoogleStatus } from "./handlers/google";
import { handlerCreateCalendarInvite, handlerSendCalendarInvite } from "./handlers/invites";
import { middlewareErrorHandler } from "./middleware/error_handler";
import { requireAuth } from "./middleware/require_auth";

type SignIn = "email-code" | "google";

const base64url = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

/** Google's token endpoint, the one outbound call of the redirect flow. */
async function withGoogleTokenEndpoint<T>(identity: { email: string; subject: string }, run: () => Promise<T>) {
  const ambient = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname === "127.0.0.1") return ambient(input, init);
    if (url.href !== "https://oauth2.googleapis.com/token")
      throw new Error(`Unexpected outbound request to ${url.origin}.`);
    const now = Math.floor(Date.now() / 1000);
    return Response.json({
      access_token: "fixture-access-token", refresh_token: "fixture-refresh-token", token_type: "Bearer", expires_in: 3600,
      scope: "openid email profile https://www.googleapis.com/auth/calendar",
      id_token: `${base64url({ alg: "RS256", typ: "JWT" })}.${base64url({
        iss: "https://accounts.google.com", aud: "auth-fixture-client", sub: identity.subject,
        email: identity.email, email_verified: true, name: "Verified owner", iat: now, exp: now + 3600,
      })}.fixture`,
    });
  };
  try { return await run(); } finally { globalThis.fetch = ambient; }
}

async function startServer() {
  const app = express();
  app.use(express.json());
  app.all("/api/auth/{*any}", toNodeHandler(auth));
  app.post("/api/v1/federation/accept", handlerFederationAccept);
  app.post("/api/v1/federation/token/rotate", requireAuth, handlerFederationRotateToken);
  app.get("/api/v1/calendars", requireAuth, handlerGetCalendars);
  app.post("/api/v1/calendars", requireAuth, handlerCreateCalendar);
  app.get("/api/v1/calendars/:id", requireAuth, handlerGetCalendar);
  app.post("/api/v1/calendars/invite", requireAuth, handlerCreateCalendarInvite);
  app.post("/api/v1/calendars/invites/:inviteId/send", requireAuth, handlerSendCalendarInvite);
  app.get("/api/v1/users/connections/google", requireAuth, handlerCheckGoogleStatus);
  app.use(middlewareErrorHandler);
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve, reject) => { server.once("listening", resolve); server.once("error", reject); });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    async request(path: string, options: { bearer?: string; body?: unknown; cookie?: string } = {}) {
      const response = await fetch(origin + path, {
        method: options.body === undefined ? "GET" : "POST",
        redirect: "manual",
        headers: {
          [CLIENT_VERSION_HEADER]: PRODUCT_VERSION,
          // Password sign-up answers same-origin browser requests only.
          origin: new URL(config.api.url).origin,
          ...(options.bearer ? { authorization: `Bearer ${options.bearer}` } : {}),
          ...(options.body === undefined ? {} : { "content-type": "application/json" }),
          ...(options.cookie ? { cookie: options.cookie } : {}),
        },
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
      });
      const text = await response.text();
      let json: any = null;
      try { json = JSON.parse(text); } catch { /* A redirect or a plain status has no JSON body. */ }
      return { status: response.status, headers: response.headers, json };
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
type Server = Awaited<ReturnType<typeof startServer>>;

const cookiesOf = (headers: Headers) => headers.getSetCookie().map((cookie) => cookie.split(";")[0]).join("; ");

/** Sign in through Better Auth's own endpoints; returns the bearer or null if it was refused. */
async function signIn(server: Server, method: SignIn, identity: { email: string; subject: string }) {
  if (method === "email-code") {
    // The server-only issuer returns the code the mail transport would carry.
    const otp = await auth.api.createVerificationOTP({ body: { email: identity.email, type: "sign-in" } });
    const response = await server.request("/api/auth/sign-in/email-otp", { body: { email: identity.email, otp } });
    return response.status === 200 ? response.json.token as string : null;
  }
  return withGoogleTokenEndpoint(identity, async () => {
    const start = await server.request("/api/auth/sign-in/social", { body: { provider: "google", callbackURL: "/", errorCallbackURL: "/refused" } });
    assert.equal(start.status, 200, "The Google redirect starts");
    const state = new URL(start.json.url).searchParams.get("state")!;
    const callback = await server.request(`/api/auth/callback/google?code=fixture&state=${encodeURIComponent(state)}`, { cookie: cookiesOf(start.headers) });
    return callback.headers.get("set-auth-token");
  });
}

/** A federated member and a local account with the same address are separate identities. */
async function separateIdentities(server: Server, signIns: SignIn[], claim = (email: string) => email) {
  const suffix = randomUUID();
  const ownerID = `auth-owner-${suffix}`;
  const identity = { email: `person-${suffix}@example.test`, subject: `google-${suffix}` };
  const federated = randomUUID(), invite = randomUUID();
  const created = new Set<string>([ownerID]);
  try {
    await db.insert(user).values({ id: ownerID, name: "Calendar owner", email: `${ownerID}@example.test` });
    await db.insert(calendars).values({ id: federated, creatorID: ownerID, name: "Federated", color: "#111111" });
    await db.insert(calendarMembers).values({ userID: ownerID, calendarID: federated, role: "owner" });
    await db.insert(calendarInvites).values({ id: invite, calendarID: federated, maxUses: 5, expiresAt: new Date(Date.now() + 600_000) });

    const claimed = claim(identity.email);
    const accepted = await server.request("/api/v1/federation/accept", { body: { token: invite,
      profile: { name: "Remote member", email: claimed, homeServer: "https://home.example.test" } } });
    assert.equal(accepted.status, 200, "The federated invite is accepted");
    let memberToken = accepted.json.memberToken as string;
    const shadowID = accepted.json.userID as string;
    created.add(shadowID);
    const shownAddress = async (calendar: string, bearer: string, member: string) => {
      const detail = await server.request(`/api/v1/calendars/${calendar}`, { bearer });
      return CalendarSchema.parse(detail.json).members.find((row) => row.id === member)?.email;
    };
    await queuePendingNotification({ userID: shadowID, kind: "fixture", subjectID: randomUUID(), payload: {}, dueAt: new Date(0) });
    const mailTo = async () => (await getDuePendingNotifications(new Date())).find((row) => row.userID === shadowID)?.email;
    // Without a local account the profile address labels the member and gets their event mail.
    assert.equal(await shownAddress(federated, memberToken, shadowID), claimed);
    assert.equal(await mailTo(), claimed);
    const memberMade = await server.request("/api/v1/calendars", { bearer: memberToken,
      body: { id: randomUUID(), creatorID: shadowID, name: "Member's own", color: "#333333", members: [] } });
    assert.equal(memberMade.status, 201);
    assert.equal(memberMade.json.members[0].email, claimed, "A new calendar shows the same label");

    let bearer: string | null = null;
    const outcomes: string[] = [];
    for (const method of signIns) {
      const result = await signIn(server, method, identity);
      outcomes.push(`${method}:${result ? "session" : "refused"}`);
      bearer = result ?? bearer;
    }

    // The member token still authenticates its own identity only.
    const memberGoogle = await server.request("/api/v1/users/connections/google", { bearer: memberToken });
    assert.equal(memberGoogle.status, 200, "The member token still authenticates its own identity");
    const linked = await db.select({ userId: account.userId }).from(account).where(eq(account.accountId, identity.subject));
    assert.ok(!linked.some((row) => row.userId === shadowID),
      `The Google account belongs to the local identity (${outcomes.join(", ")})`);
    assert.ok(bearer && outcomes.every((outcome) => outcome.endsWith(":session")), `Every verified sign-in gets a session: ${outcomes.join(", ")}`);

    const signedIn = await db.select({ userId: session.userId }).from(session).where(eq(session.token, bearer.split(".")[0]!));
    assert.equal(signedIn.length, 1, "The returned bearer is a stored session");
    const localID = signedIn[0]!.userId;
    created.add(localID);
    assert.notEqual(localID, shadowID, "The verified person is a separate local identity");

    const made = await server.request("/api/v1/calendars", { bearer,
      body: { id: randomUUID(), creatorID: localID, name: "Local only", color: "#222222", members: [] } });
    assert.equal(made.status, 201, "The local identity can create a calendar");
    const local = made.json.id as string;

    const isolated = async (stage: string) => {
      // Each principal reads exactly its own resources, in the list and by id.
      for (const [who, token, own, foreign] of [["member token", memberToken, federated, local], ["local session", bearer!, local, federated]] as const) {
        const list = await server.request("/api/v1/calendars", { bearer: token });
        const ids = (list.json as { id: string }[]).map((row) => row.id);
        assert.ok(ids.includes(own) && !ids.includes(foreign), `${stage}: ${who} lists only its own calendars`);
        assert.equal((await server.request(`/api/v1/calendars/${own}`, { bearer: token })).status, 200, `${stage}: ${who} reads its own calendar`);
        assert.equal((await server.request(`/api/v1/calendars/${foreign}`, { bearer: token })).status, 403, `${stage}: ${who} cannot read the other identity's calendar`);
      }
      const google = await server.request("/api/v1/users/connections/google", { bearer: memberToken });
      assert.equal(google.json.isLinked, false, `${stage}: the member token sees no linked account`);
    };
    await isolated("after sign-in");
    for (const path of ["/api/v1/calendars", `/api/v1/calendars/${federated}`, `/api/v1/calendars/${local}`])
      assert.equal((await server.request(path)).status, 401, "No credential reads nothing");

    // Renewing the member credential keeps its principal: neither a rotation nor
    // another accept moves it to the local identity, and a session cannot rotate.
    assert.equal((await server.request("/api/v1/federation/token/rotate", { bearer, body: {} })).status, 401, "A session is not a member token");
    const rotated = await server.request("/api/v1/federation/token/rotate", { bearer: memberToken, body: {} });
    assert.equal(rotated.status, 200, "The member token rotates");
    assert.equal((await server.request("/api/v1/calendars", { bearer: memberToken })).status, 401, "The exchanged token is dead");
    memberToken = rotated.json.memberToken;
    await isolated("after rotation");
    const again = await server.request("/api/v1/federation/accept", { bearer: memberToken, body: { token: invite,
      profile: { name: "Remote member", email: claimed, homeServer: "https://home.example.test" } } });
    assert.equal(again.json.userID, shadowID, "A proved accept stays on the shadow");
    memberToken = again.json.memberToken;
    await isolated("after another accept");

    // The address now belongs to a local account, so no shadow account keeps or
    // takes it: members see a fixed valid value and nothing is mailed.
    const later = await server.request("/api/v1/federation/accept", { body: { token: invite,
      profile: { name: "Later member", email: claimed, homeServer: "https://home.example.test" } } });
    assert.equal(later.status, 200);
    created.add(later.json.userID);
    for (const id of [shadowID, later.json.userID as string]) {
      assert.deepEqual(await db.select({ contact: user.contactEmail }).from(user).where(eq(user.id, id)), [{ contact: null }]);
      assert.equal(await shownAddress(federated, memberToken, id), "unknown@federated.invalid");
    }
    assert.equal(await mailTo(), null, "A shadow without a contact address is never mailed");
    // As if giving the address up had failed: no mail goes there, and the next sign-in repairs it.
    await db.update(user).set({ contactEmail: claimed }).where(eq(user.id, shadowID));
    assert.equal(await mailTo(), null, "A local account's verified address gets no mail for a shadow");
    assert.ok(await signIn(server, signIns[0]!, identity));
    assert.deepEqual(await db.select({ contact: user.contactEmail }).from(user).where(eq(user.id, shadowID)), [{ contact: null }]);

    const reserved = await server.request("/api/v1/federation/accept", { body: { token: invite,
      profile: { name: "Reserved member", email: `reserved-${suffix}@Federated.Invalid`, homeServer: "https://home.example.test" } } });
    assert.equal(reserved.status, 200);
    created.add(reserved.json.userID);
    assert.deepEqual(await db.select({ contact: user.contactEmail }).from(user).where(eq(user.id, reserved.json.userID)), [{ contact: null }],
      "An address on the reserved domain is not contact data");

    const invited = await server.request("/api/v1/calendars/invite", { bearer,
      body: { id: randomUUID(), calendarID: local, expiresAt: null, maxUses: 1 } });
    assert.equal(invited.status, 201);
    const inviteID = InviteSchema.parse(invited.json).id;
    assert.deepEqual(await db.select({ by: calendarInvites.createdBy }).from(calendarInvites).where(eq(calendarInvites.id, inviteID)),
      [{ by: localID }], "An invite records who made it");
    const sent = await server.request(`/api/v1/calendars/invites/${inviteID}/send`, { bearer, body: { email: "someone@federated.invalid" } });
    assert.equal(sent.status, 400);
    assert.match(JSON.stringify(sent.json), /with one address/, "An invite is not mailed to the reserved domain");
  } finally {
    for (const row of await db.select({ id: user.id }).from(user).where(like(user.email, `%${suffix}%`))) created.add(row.id);
    const ids = [...created];
    await db.delete(calendars).where(inArray(calendars.creatorID, ids));
    await db.delete(memberTokens).where(inArray(memberTokens.userID, ids));
    await db.delete(user).where(inArray(user.id, ids));
  }
}

/** No sign-up and no change of address gives a local account the shadow accounts' domain. */
async function reservedDomain(server: Server) {
  const suffix = randomUUID(), password = `fixture-${suffix}`;
  const reserved = (name: string) => `${name}-${suffix}@Federated.Invalid`;
  const own = `own-${suffix}@example.test`;
  const refused = (response: { status: number; json: any }, path: string) => {
    assert.equal(response.status, 400, `${path} is refused`);
    assert.equal(response.json.code, "RESERVED_EMAIL", `${path} names the reason`);
  };
  try {
    refused(await server.request("/api/auth/sign-up/email", { body: { name: "Fixture", email: reserved("password"), password } }), "Password sign-up");
    for (const method of ["email-code", "google"] as const)
      assert.equal(await signIn(server, method, { email: reserved(method), subject: `google-${suffix}` }), null, `${method} sign-up is refused`);

    const signUp = await server.request("/api/auth/sign-up/email", { body: { name: "Fixture", email: own, password } });
    assert.equal(signUp.status, 200, "Any other address signs up");
    const id = signUp.json.user.id as string, bearer = signUp.headers.get("set-auth-token")!;
    for (const emailVerified of [false, true]) {
      await db.update(user).set({ emailVerified }).where(eq(user.id, id));
      refused(await server.request("/api/auth/change-email", { bearer, body: { newEmail: reserved("changed") } }), "A change request");
    }
    // The link that completes a change writes through the same check.
    const { secret } = await auth.$context;
    const change = async (to: string) => server.request(`/api/auth/verify-email?token=${encodeURIComponent(
      await createEmailVerificationToken(secret, own, to, 600, { requestType: "change-email-verification", userId: id }))}`, { bearer });
    refused(await change(reserved("changed")), "Completing a change");
    assert.deepEqual(await db.select({ email: user.email }).from(user).where(like(user.email, `%${suffix}%`)), [{ email: own }],
      "No refused attempt leaves a row or changes one");

    // A completed change proves the new address, so a shadow account gives it up.
    const shadow = `fed_${suffix}`, next = `next-${suffix}@example.test`;
    await db.insert(user).values({ id: shadow, name: "Remote member", email: `${shadow}@federated.invalid`, isExternal: true, contactEmail: next });
    assert.equal((await change(next)).status, 200, "Any other address can be changed to");
    assert.deepEqual(await db.select({ email: user.email }).from(user).where(and(eq(user.id, id), eq(user.emailVerified, true))), [{ email: next }]);
    assert.deepEqual(await db.select({ contact: user.contactEmail }).from(user).where(eq(user.id, shadow)), [{ contact: null }]);
  } finally { await db.delete(user).where(like(user.email, `%${suffix}%`)); }
}

async function main() {
  assert.equal(process.env.ENVIRONMENT, "test", "Use only a disposable PostgreSQL database.");
  const server = await startServer();
  try {
    await separateIdentities(server, ["email-code", "google"]);
    await separateIdentities(server, ["google", "email-code"]);
    // Sign-in lowercases every address; the profile keeps its own letter case.
    await separateIdentities(server, ["email-code"], (email) => email.replace("person", "Person"));
    await reservedDomain(server);
  } finally { await server.close(); }
  console.log("shadow account sign-in integration self-check: OK");
}

main().then(() => process.exit(0)).catch((error) => { console.error(error); process.exit(1); });
