// A stream lives as long as the session it was opened with. Real server, real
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
  const { requireAuth } = await import("./middleware/require_auth");
  const { middlewareSessionEnds, observeSessionEnds } = await import("./session_ends");
  const { issueMemberToken } = await import("./federation_tokens");
  const { check, finish } = checks();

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
  app.post("/api/v1/users/delete/confirm", handlerConfirmDeleteUser);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  async function post(path: string, body: unknown, bearer?: string) {
    const answer = await request(origin + path, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, ...(bearer && { authorization: `Bearer ${bearer}` }) },
      body: JSON.stringify(body),
    });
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
  /** An account with a password and a stream for each of its sessions. */
  async function person({ emailVerified = true, sessions = 2 } = {}) {
    const { id, email } = await makeUser(emailVerified);
    await db.insert(t.account).values({ id: randomUUID(), accountId: id, userId: id, providerId: "credential", password: await hashPassword(PASSWORD) });
    const tokens = await Promise.all(Array.from({ length: sessions }, () => newSession(id)));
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
    await one.streams[0]!.end;
    await staysOpen(one.id, one.streams[1]!);
  });
  await check("a session revoked from another device loses its stream", async () => {
    const one = await person();
    await post("/api/auth/revoke-session", { token: one.tokens[0] }, one.tokens[1]);
    await one.streams[0]!.end;
    await staysOpen(one.id, one.streams[1]!);
  });
  await check("signing out the other devices keeps this one", async () => {
    const one = await person({ sessions: 3 });
    await post("/api/auth/revoke-other-sessions", {}, one.tokens[2]);
    await Promise.all([one.streams[0]!.end, one.streams[1]!.end]);
    await staysOpen(one.id, one.streams[2]!);
  });
  await check("signing out everywhere ends every stream", async () => {
    const one = await person();
    await post("/api/auth/revoke-sessions", {}, one.tokens[0]);
    await allEnd(one);
  });
  await check("a changed password ends the old sessions' streams once the new session is answered", async () => {
    const one = await person();
    order.length = 0;
    const { token } = await post("/api/auth/change-password",
      { currentPassword: PASSWORD, newPassword: `${PASSWORD}-2`, revokeOtherSessions: true }, one.tokens[0]);
    await allEnd(one);
    assert.deepEqual(order, ["answered", "stream ended", "stream ended"]);
    await staysOpen(one.id, await stream(token));
  });
  await check("a reset password ends every stream", async () => {
    const one = await person();
    await post("/api/auth/request-password-reset", { email: one.email });
    const token = linkIn(mailTo(one.email, /Reset your password/).html, "/reset-password").searchParams.get("token");
    await post("/api/auth/reset-password", { token, newPassword: `${PASSWORD}-2` });
    await allEnd(one);
  });
  await check("the proof of an address ends the streams from before it", async () => {
    const one = await person({ emailVerified: false });
    const otp = await auth.api.createVerificationOTP({ body: { email: one.email, type: "email-verification" } });
    await post("/api/auth/email-otp/verify-email", { email: one.email, otp });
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
  await check("nobody else's stream was touched", async () => {
    await staysOpen(bystander.id, bystander.streams[0]!);
  });

  server.closeAllConnections();
  server.close();
  await cleanUp();
  finish("session ends");
}

main().then(() => process.exit(0)).catch((error) => { console.error(error); process.exit(1); });
