// A stream lives as long as the session it was opened with, and the reminders of
// a browser until that session is ended on purpose. Real server, real
// sessions and Better Auth's own routes; only the ping is given by hand.
import assert from "node:assert/strict";
import { on, once } from "node:events";
import { get, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { APIError } from "better-auth/api";
import { hashPassword } from "better-auth/crypto";
import { toNodeHandler } from "better-auth/node";
import { eq } from "drizzle-orm";
import express from "express";
import { CLIENT_VERSION_HEADER, PRODUCT_VERSION } from "@musubi/types";
import { databaseLocks } from "./handlers/database_locks.fixture";
import { checks, ORIGIN, setUp } from "./handlers/social_account.fixture";

const PASSWORD = "password-of-the-account";

const request = globalThis.fetch;
const pings = new Set<() => void>();
const startInterval = globalThis.setInterval;
globalThis.setInterval = ((run: () => void, delay?: number) => {
  if (delay !== 25_000) return startInterval(run, delay);
  pings.add(run);
  return startInterval(() => {}, delay);
}) as typeof setInterval;

async function main() {
  const fixture = await setUp();
  const { cleanUp, db, linkIn, mailTo, makeUser, newSession, tables: t } = fixture;
  const { auth } = await import("@musubi/auth");
  const { handlerStream, notifyCalendarMembers, recheckStreams } = await import("./handlers/stream");
  const { handlerConfirmDeleteUser } = await import("./handlers/users");
  const { handlerSubscribePush } = await import("./handlers/push");
  const { requireAuth } = await import("./middleware/require_auth");
  const { middlewareErrorHandler } = await import("./middleware/error_handler");
  const { middlewareSessionEnds, observeSessionEnds } = await import("./session_ends");
  const { issueMemberToken } = await import("./federation_tokens");
  const { check, finish } = checks();
  const locks = databaseLocks();

  observeSessionEnds();
  const order: string[] = [];
  const app = express();
  app.use((req, res, next) => {
    res.once("close", () => order.push(req.path === "/api/stream" ? "stream ended" : "answered"));
    next();
  });
  app.use(middlewareSessionEnds, express.json());
  app.all("/api/auth/{*any}", toNodeHandler(auth));
  app.get("/api/stream", requireAuth, handlerStream);
  app.post("/api/v1/push/subscriptions", requireAuth, handlerSubscribePush);
  app.post("/api/v1/users/delete/confirm", handlerConfirmDeleteUser);
  app.use(middlewareErrorHandler);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const send = (path: string, body: unknown, bearer?: string) => request(origin + path, {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN, [CLIENT_VERSION_HEADER]: PRODUCT_VERSION, ...(bearer && { authorization: `Bearer ${bearer}` }) },
    body: JSON.stringify(body),
  });
  async function post(path: string, body: unknown, bearer?: string) {
    const answer = await send(path, body, bearer);
    assert.equal(answer.status, 200, `${path}: ${await answer.clone().text()}`);
    return answer.json() as Promise<any>;
  }
  async function stream(bearer: string) {
    const opening = get(`${origin}/api/stream`, { headers: { authorization: `Bearer ${bearer}`, [CLIENT_VERSION_HEADER]: PRODUCT_VERSION } });
    const [response] = await once(opening, "response") as [IncomingMessage];
    assert.equal(response.statusCode, 200);
    const end = once(response.resume(), "end", { signal: AbortSignal.timeout(10_000) });
    end.catch(() => undefined);
    return {
      end,
      async hears(id: string) {
        for await (const [chunk] of on(response, "data", { close: ["end"], signal: AbortSignal.timeout(10_000) })) {
          if (String(chunk).includes(id)) return;
        }
        assert.fail("the stream of a session that goes on was ended");
      },
    };
  }
  const endpoint = (userID: string, name: string | number) => `https://push.example.test/${userID}/${name}`;
  const subscribe = async (userID: string, name: string | number, bearer: string) =>
    (await send("/api/v1/push/subscriptions", { endpoint: endpoint(userID, name), keys: { auth: "a", p256dh: "p" } }, bearer)).status;
  /** The browsers that the next dispatch sends to, by name. */
  const browsers = async (userID: string) => {
    await t.deletePushSubscriptionsOfEndedSessions();
    return (await db.select().from(t.pushSubscriptions).where(eq(t.pushSubscriptions.userID, userID)))
    .map((row) => row.endpoint.split("/").pop()).sort();
  };
  /**
   * An account with a password and a stream for each of its sessions. Each session has a browser with
   * reminders, called by its number; `old` names no session and that of `gone` has expired and is still stored. */
  async function person({ emailVerified = true, sessions = 2 } = {}) {
    const { id, email } = await makeUser(emailVerified);
    await db.insert(t.account).values({ id: randomUUID(), accountId: id, userId: id, providerId: "credential", password: await hashPassword(PASSWORD) });
    const tokens = await Promise.all(Array.from({ length: sessions }, () => newSession(id)));
    for (const [n, token] of tokens.entries()) assert.equal(await subscribe(id, n, token), 204);
    const [expired] = await db.update(t.session).set({ expiresAt: new Date(Date.now() - 1_000) })
      .where(eq(t.session.token, await newSession(id))).returning();
    await db.insert(t.pushSubscriptions).values([
      { userID: id, endpoint: endpoint(id, "old"), auth: "a", p256dh: "p" },
      { userID: id, endpoint: endpoint(id, "gone"), auth: "a", p256dh: "p", sessionID: expired!.id },
    ]);
    return { id, email, tokens, streams: await Promise.all(tokens.map(stream)) };
  }
  type Person = Awaited<ReturnType<typeof person>>;
  async function staysOpen(id: string, one: Person["streams"][number]) {
    await recheckStreams(id);
    const news = randomUUID();
    const heard = one.hears(news);
    notifyCalendarMembers([id], "event_updated", { id: news });
    await heard;
  }
  const allEnd = (one: Person) => Promise.all(one.streams.map(({ end }) => end));

  const bystander = await person({ sessions: 1 });

  await check("signing out ends the stream of that session only", async () => {
    const one = await person();
    await post("/api/auth/sign-out", {}, one.tokens[0]);
    assert.deepEqual(await browsers(one.id), ["1", "gone", "old"]);
    await one.streams[0]!.end;
    await staysOpen(one.id, one.streams[1]!);
  });
  await check("a session revoked from another device loses its stream", async () => {
    const one = await person();
    await post("/api/auth/revoke-session", { token: one.tokens[0] }, one.tokens[1]);
    assert.deepEqual(await browsers(one.id), ["1", "gone", "old"]);
    await one.streams[0]!.end;
    await staysOpen(one.id, one.streams[1]!);
  });
  await check("signing out the other devices keeps this one", async () => {
    const one = await person({ sessions: 3 });
    await post("/api/auth/revoke-other-sessions", {}, one.tokens[2]);
    assert.deepEqual(await browsers(one.id), ["2"]);
    await Promise.all([one.streams[0]!.end, one.streams[1]!.end]);
    await staysOpen(one.id, one.streams[2]!);
  });
  await check("signing out the other devices also ends the reminders of expired sessions", async () => {
    const one = await person({ sessions: 1 });
    await post("/api/auth/revoke-other-sessions", {}, one.tokens[0]);
    assert.deepEqual(await browsers(one.id), ["0"]);
  });
  await check("signing out everywhere ends every stream", async () => {
    const one = await person();
    await post("/api/auth/revoke-sessions", {}, one.tokens[0]);
    assert.deepEqual(await browsers(one.id), []);
    await allEnd(one);
  });
  await check("a changed password ends the old sessions' streams once the new session is answered", async () => {
    const one = await person();
    order.length = 0;
    const { token } = await post("/api/auth/change-password",
      { currentPassword: PASSWORD, newPassword: `${PASSWORD}-2`, revokeOtherSessions: true }, one.tokens[0]);
    assert.deepEqual(await browsers(one.id), []);
    await allEnd(one);
    assert.deepEqual(order, ["answered", "stream ended", "stream ended"]);
    assert.equal(await subscribe(one.id, 0, token), 204);
    assert.deepEqual(await browsers(one.id), ["0"]);
    await staysOpen(one.id, await stream(token));
  });
  await check("a changed password that keeps the other devices ends the reminders without a session", async () => {
    const one = await person();
    await post("/api/auth/change-password", { currentPassword: PASSWORD, newPassword: `${PASSWORD}-2` }, one.tokens[0]);
    assert.deepEqual(await browsers(one.id), ["0", "1"]);
    await staysOpen(one.id, one.streams[1]!);
  });
  await check("a reset password ends every stream", async () => {
    const one = await person();
    await post("/api/auth/request-password-reset", { email: one.email });
    const token = linkIn(mailTo(one.email, /Reset your password/).html, "/reset-password").searchParams.get("token");
    await post("/api/auth/reset-password", { token, newPassword: `${PASSWORD}-2` });
    assert.deepEqual(await browsers(one.id), []);
    await allEnd(one);
  });
  await check("a password reset without any session left ends the reminders too", async () => {
    const one = await person({ sessions: 0 });
    await t.deleteExpiredSessions();
    assert.equal(await db.$count(t.session, eq(t.session.userId, one.id)), 0);
    const otp = await auth.api.createVerificationOTP({ body: { email: one.email, type: "forget-password" } });
    await post("/api/auth/email-otp/reset-password", { email: one.email, otp, password: `${PASSWORD}-2` });
    assert.deepEqual(await browsers(one.id), []);
  });
  await check("the proof of an address ends the streams from before it", async () => {
    const one = await person({ emailVerified: false });
    const otp = await auth.api.createVerificationOTP({ body: { email: one.email, type: "email-verification" } });
    await post("/api/auth/email-otp/verify-email", { email: one.email, otp });
    assert.deepEqual(await browsers(one.id), []);
    await allEnd(one);
  });
  await check("a deleted account has no stream left", async () => {
    const one = await person();
    await post("/api/auth/delete-user", {}, one.tokens[0]);
    await staysOpen(one.id, one.streams[0]!);
    const token = linkIn(mailTo(one.email, /Confirm account deletion/).html, "/delete-account").searchParams.get("token");
    await post("/api/v1/users/delete/confirm", { token });
    await allEnd(one);
  });

  const setExpiry = (token: string, expiresAt: Date) => db.update(t.session).set({ expiresAt }).where(eq(t.session.token, token));
  await check("the ping ends the stream of an expired session and prolongs none", async () => {
    const one = await person();
    const soon = new Date(Date.now() + 60_000);
    await setExpiry(one.tokens[0]!, new Date(Date.now() - 1_000));
    await setExpiry(one.tokens[1]!, soon);
    pings.forEach((ping) => ping());
    await one.streams[0]!.end;
    await staysOpen(one.id, one.streams[1]!);
    const [kept] = await db.select().from(t.session).where(eq(t.session.token, one.tokens[1]!));
    assert.equal(kept!.expiresAt.getTime(), soon.getTime());
  });
  await check("an expired session keeps its reminders until it is signed out", async () => {
    const one = await person();
    const past = new Date(Date.now() - 1_000);
    const all = ["0", "1", "gone", "old"];
    await setExpiry(one.tokens[0]!, past);
    assert.equal(await subscribe(one.id, 0, one.tokens[0]!), 401);
    assert.equal(await db.$count(t.session, eq(t.session.userId, one.id)), 2);
    assert.deepEqual(await browsers(one.id), all);
    // Another account: the end above has the streams of the first one looked up, which reads its sessions.
    const other = await person();
    await setExpiry(other.tokens[1]!, past);
    await post("/api/auth/sign-out", {}, other.tokens[1]);
    assert.deepEqual(await browsers(other.id), ["0", "gone", "old"]);
    const later = await newSession(one.id);
    await setExpiry(later, past);
    assert.equal(await subscribe(one.id, "later", await newSession(one.id)), 204);
    await t.deleteExpiredSessions();
    assert.deepEqual(await browsers(one.id), ["0", "1", "gone", "later", "old"]);
  });
  await check("a registration ends with its session, whichever of the two comes first", async () => {
    const one = await person();
    const all = await db.select().from(t.session).where(eq(t.session.userId, one.id));
    const register = (n: number, name: string) => t.savePushSubscription({ auth: "a", endpoint: endpoint(one.id, name), p256dh: "p",
      sessionID: all.find(({ token }) => token === one.tokens[n])!.id, userID: one.id });
    await register(0, "first");
    await post("/api/auth/sign-out", {}, one.tokens[0]);
    await register(0, "late");
    await register(1, "other");
    assert.deepEqual(await browsers(one.id), ["1", "gone", "old", "other"]);
  });
  await check("a session ends although nothing can be deleted then, and the next dispatch finds what it left", async () => {
    const one = await person();
    await locks.failing("push_subscriptions", `OLD.user_id = '${one.id}'`, async () => {
      await post("/api/auth/sign-out", {}, one.tokens[0]);
      await assert.rejects(t.deletePushSubscriptionsOfEndedSessions());
    }, "DELETE");
    assert.deepEqual(await browsers(one.id), ["1", "gone", "old"]);
  });
  await check("nothing is signed out or changed while the reminders without a session cannot be deleted", async () => {
    const one = await person();
    const state = async () => ({
      sessions: (await db.select({ id: t.session.id }).from(t.session).where(eq(t.session.userId, one.id))).map(({ id }) => id).sort(),
      passwords: await db.select({ password: t.account.password }).from(t.account).where(eq(t.account.userId, one.id)),
    });
    const before = await state();
    const otp = await auth.api.createVerificationOTP({ body: { email: one.email, type: "forget-password" } });
    await locks.failing("push_subscriptions", `OLD.user_id = '${one.id}'`, async () => {
      for (const [path, body, bearer] of [
        ["/api/auth/revoke-sessions", {}, one.tokens[0]],
        ["/api/auth/revoke-other-sessions", {}, one.tokens[0]],
        ["/api/auth/change-password", { currentPassword: PASSWORD, newPassword: `${PASSWORD}-2`, revokeOtherSessions: true }, one.tokens[0]],
        ["/api/auth/change-password", { currentPassword: PASSWORD, newPassword: `${PASSWORD}-2` }, one.tokens[0]],
        ["/api/auth/email-otp/reset-password", { email: one.email, otp, password: `${PASSWORD}-2` }, undefined],
      ] as const) {
        assert.equal((await send(path, body, bearer)).status, 500, path);
        assert.deepEqual(await state(), before, path);
      }
    }, "DELETE");
    assert.deepEqual(await browsers(one.id), ["0", "1", "gone", "old"]);
  });
  await check("a session that cannot be looked up keeps its stream, a refused one does not", async () => {
    const one = await person({ sessions: 1 });
    const { getSession } = auth.api;
    const answerWith = (status: "INTERNAL_SERVER_ERROR" | "LOCKED") => {
      auth.api.getSession = (async () => { throw new APIError(status); }) as unknown as typeof getSession;
    };
    try {
      answerWith("INTERNAL_SERVER_ERROR");
      await staysOpen(one.id, one.streams[0]!);
      answerWith("LOCKED");
      await recheckStreams(one.id);
      await allEnd(one);
    } finally {
      auth.api.getSession = getSession;
    }
  });
  await check("the ping ends the stream of another server whose token was replaced", async () => {
    const { id } = await makeUser();
    await db.update(t.user).set({ isExternal: true, email: `${id}@federated.invalid` }).where(eq(t.user.id, id));
    const [old, next] = [issueMemberToken(), issueMemberToken()];
    await t.replaceMemberToken(id, old.tokenHash);
    const [before, other] = [await stream(old.raw), await stream(bystander.tokens[0]!)];
    pings.forEach((ping) => ping());
    await staysOpen(id, before);
    await t.replaceMemberToken(id, next.tokenHash);
    const after = await stream(next.raw);
    pings.forEach((ping) => ping());
    await before.end;
    await staysOpen(id, after);
    await staysOpen(bystander.id, other);
  });
  await check("the ping ends a stream whose credential now stands for somebody else", async () => {
    const [first, second] = [await makeUser(), await makeUser()];
    for (const { id } of [first, second]) await db.update(t.user).set({ isExternal: true, email: `${id}@federated.invalid` }).where(eq(t.user.id, id));
    const [moved, next] = [issueMemberToken(), issueMemberToken()];
    await t.replaceMemberToken(first.id, moved.tokenHash);
    const before = await stream(moved.raw);
    await t.replaceMemberToken(first.id, next.tokenHash);
    await t.replaceMemberToken(second.id, moved.tokenHash);
    pings.forEach((ping) => ping());
    await before.end;
    await staysOpen(second.id, await stream(moved.raw));
  });
  await check("nobody else's stream or reminders were touched", async () => {
    await staysOpen(bystander.id, bystander.streams[0]!);
    assert.deepEqual(await browsers(bystander.id), ["0", "gone", "old"]);
  });

  server.closeAllConnections();
  server.close();
  await locks.close();
  await cleanUp();
  finish("session ends");
}

main().then(() => process.exit(0)).catch((error) => { console.error(error); process.exit(1); });
