import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { eq, sql, inArray } from "drizzle-orm";
import express, { type Request, type Response as PageResponse } from "express";
import { databaseLocks } from "./handlers/database_locks.fixture";
import { assertRefused, checks, ORIGIN, REFUSAL, setUp } from "./handlers/social_account.fixture";

// Accounts that an upgrade made local are finished while the server already
// serves. Until its turn is over such an account is locked, and only that one.

const PASSWORD = "password-of-the-account";
const LARGE = 5_000;
const NEW_PASSWORD = "password-after-reset";
const LOCKED = [423, "ACCOUNT_NOT_READY"];
// Where an address has to be confirmed first, a password never gets as far as the lock.
const passwordAnswer = process.env.REQUIRE_EMAIL_VERIFICATION === "true" ? [403, "EMAIL_NOT_VERIFIED"] : LOCKED;
const MESSAGE = "Your account is being updated after a server upgrade. Try again in a few minutes.";

async function main() {
  process.env.LOG_LEVEL = "info";
  const ambientFetch = globalThis.fetch;
  const server = await setUp();
  const { newAddress, makeUser, findUser, idToken, send, post, start, comeBack, newSession, sessions, cleanUp, mailTo, linkIn, db, tables: t } = server;
  const { check, finish } = checks();
  const { holding, waiting, failing, close } = databaseLocks();
  // Loaded after the settings of the fixture: configuration is read once, at import.
  const { logger } = await import("@musubi/config");
  const { CLIENT_VERSION_HEADER, PRODUCT_VERSION } = await import("@musubi/types");
  const { hashMemberToken } = await import("./federation_tokens");
  const { auth } = await import("@musubi/auth");
  const { handlerConfirmDeleteUser } = await import("./handlers/users");
  const { handlerEmailVerifiedPage } = await import("./handlers/pages");
  const { runMemberConversions } = await import("./member_conversions");
  const { middlewareErrorHandler } = await import("./middleware/error_handler");
  const { requireAuth } = await import("./middleware/require_auth");
  const { stopHere } = await import("./stop_signal.fixture");

  const app = express();
  app.get("/whoami", requireAuth, (req, res) => { res.json({ id: req.user!.id }); });
  app.use(middlewareErrorHandler);
  const listener = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve, reject) => { listener.once("listening", resolve); listener.once("error", reject); });
  const api = async (bearer: string) => {
    const response = await ambientFetch(`http://127.0.0.1:${(listener.address() as AddressInfo).port}/whoami`,
      { headers: { authorization: `Bearer ${bearer}`, [CLIENT_VERSION_HEADER]: PRODUCT_VERSION } });
    const body = await response.json() as { id?: string; error?: string };
    return [response.status, body.id ?? body.error];
  };
  const answer = async (response: Response) => [response.status, (await response.json() as { code?: string } | null)?.code];
  const getSession = (bearer: string) => send("/api/auth/get-session", { bearer });

  /** An account with a password, a Google sign-in, a session and an invite, before it waits for anything. */
  async function person() {
    const email = newAddress(), subject = randomUUID();
    assert.equal((await post("/sign-up/email", { email, password: PASSWORD, name: "Somebody" })).status, 200);
    const { id } = (await findUser(email))!;
    await db.insert(t.account).values({ id: randomUUID(), userId: id, providerId: "google", accountId: subject });
    const calendar = await t.createCalendar({ creatorID: id, name: "Own", color: "#000000" });
    await db.insert(t.calendarInvites).values({ calendarID: calendar.id });
    return { id, email, subject, calendar: calendar.id, token: await newSession(id) };
  }
  /** As migration 0088 leaves an account that a sign-in had reached. */
  const mark = (id: string) => db.update(t.user).set({ homeServer: "https://home.example.test" }).where(eq(t.user.id, id));
  async function waitingPerson() {
    const account = await person();
    await mark(account.id);
    return account;
  }
  const row = async (id: string) => (await db.select().from(t.user).where(eq(t.user.id, id)))[0];
  const codeFor = async (email: string, type: string) => {
    assert.equal((await post("/email-otp/send-verification-otp", { email, type })).status, 200);
    return /^(\d{6}) is your/.exec(mailTo(email, /is your Musubi code/).subject)![1];
  };
  const convert = () => t.finishMemberConversions((_id, error) => { throw error; });
  type Person = Awaited<ReturnType<typeof person>>;
  const usable = async ({ id, token }: Person) => {
    assert.deepEqual(await api(token), [200, id]);
    assert.equal((await getSession(token)).status, 200);
  };
  const locked = async ({ token }: Person) => {
    const refused = await getSession(token);
    assert.equal(refused.status, 423);
    assert.deepEqual(await refused.json(), { code: "ACCOUNT_NOT_READY", message: MESSAGE });
    assert.deepEqual(await api(token), [423, MESSAGE]);
  };

  /** `next` waits for the next line of one event in the server's log. */
  function readLog() {
    const lines: { event: string; level: string; fields: Record<string, unknown> }[] = [];
    let wake = () => {};
    logger.sink = (level, event, fields) => { lines.push({ event, level, fields }); wake(); };
    return async (event: string): Promise<Record<string, unknown>> => {
      for (;;) {
        const index = lines.findIndex((line) => line.event === event);
        if (index >= 0) {
          const { level, fields } = lines.splice(0, index + 1)[index];
          return { level, ...fields };
        }
        await new Promise<void>((resolve) => { wake = resolve; });
      }
    };
  }

  try {
    const bystander = await person();

    await check("a waiting account is locked everywhere, and only that one", async () => {
      const account = await waitingPerson();
      const state = async () => [await row(account.id), await server.accountsOf(account.id), await sessions(account.id)];
      const before = await state();
      await locked(account);
      await usable(bystander);

      const { email, subject } = account;
      const google = { provider: "google", idToken: { token: idToken("google", { email, email_verified: true }, subject) } };
      assert.deepEqual(await answer(await post("/sign-in/email", { email, password: PASSWORD })), passwordAnswer, "password");
      assert.deepEqual(await answer(await post("/sign-in/email-otp", { email, otp: await codeFor(email, "sign-in") })), LOCKED, "sign-in code");
      assert.deepEqual(await answer(await post("/sign-in/social", google)), LOCKED, "provider token");
      const redirected = await comeBack("google", google.idToken.token, await start("/sign-in/social", "google"));
      assert.equal(redirected, `${ORIGIN}/failed?error=ACCOUNT_NOT_READY`, "provider redirect");
      assert.deepEqual(await state(), before, "no refused sign-in changed the account, its sign-ins or its sessions");

      const token = `member-${randomUUID()}`;
      await db.insert(t.memberTokens).values({ userID: account.id, tokenHash: hashMemberToken(token) });
      assert.deepEqual(await api(token), [401, "Unauthorized"], "member token");
      assert.deepEqual(await convert(), { finished: 1, failed: 0 });
      await usable(account);
    });

    await check("a reset and a confirmation wait too, and work afterwards", async () => {
      const account = await person();
      const { id, email } = account;
      await post("/request-password-reset", { email });
      const resetToken = linkIn(mailTo(email, /Reset your password/).html, "/reset-password").searchParams.get("token");
      await post("/send-verification-email", { email });
      const link = linkIn(mailTo(email, /Confirm your email/).html, "/verify-email");
      const mailed: [string, Record<string, unknown>][] = [
        ["/email-otp/verify-email", { email, otp: await codeFor(email, "email-verification") }],
        ["/sign-in/email-otp", { email, otp: await codeFor(email, "sign-in") }],
        ["/email-otp/reset-password", { email, otp: await codeFor(email, "forget-password"), password: NEW_PASSWORD }],
        ["/reset-password", { token: resetToken, newPassword: NEW_PASSWORD }],
      ];
      await mark(id);
      const before = [await row(id), await server.accountsOf(id)];

      for (const attempt of ["first", "second"]) {
        for (const [path, body] of mailed) assert.deepEqual(await answer(await post(path, body)), LOCKED, `${attempt} ${path}`);
      }
      const opened = await send(link.pathname + link.search);
      assert.deepEqual([opened.status, new URL(opened.headers.get("location")!, ORIGIN).searchParams.get("error")], [302, "ACCOUNT_NOT_READY"]);
      assert.deepEqual([await row(id), await server.accountsOf(id)], before, "nothing was confirmed or changed");

      assert.deepEqual(await convert(), { finished: 1, failed: 0 });
      await usable(account);
      assert.equal((await send(link.pathname + link.search)).headers.get("location")?.includes("error="), false, "the same link works");
      assert.equal((await row(id)).emailVerified, true);
      for (const [path, body] of mailed) assert.equal((await post(path, body)).status, 200, `the same ${path} works`);
      for (const [path, body] of mailed) assert.equal((await post(path, body)).status, 400, `${path} works once`);
    });

    await check("a code given back keeps its count of wrong attempts", async () => {
      const { email } = await waitingPerson(), otp = await codeFor(email, "sign-in");
      const attempt = async (code: string) => answer(await post("/sign-in/email-otp", { email, otp: code }));
      const wrong = otp === "000000" ? "000001" : "000000";
      assert.deepEqual(await attempt(wrong), [400, "INVALID_OTP"]);
      assert.deepEqual(await attempt(wrong), [400, "INVALID_OTP"]);
      assert.deepEqual(await attempt(otp), LOCKED);
      assert.deepEqual(await attempt(wrong), [400, "INVALID_OTP"]);
      assert.deepEqual(await attempt(otp), [403, "TOO_MANY_ATTEMPTS"]);
      assert.deepEqual(await convert(), { finished: 1, failed: 0 });
    });

    await check("an unverified provider address does not tell that an account waits", async () => {
      // Only a confirmed address can be matched by a provider sign-in at all.
      const [waits, ordinary] = [await waitingPerson(), await person()];
      await db.update(t.user).set({ emailVerified: true }).where(inArray(t.user.id, [waits.id, ordinary.id]));
      const refusal = async (address: string) => {
        const token = idToken("microsoft", { email: address });
        const response = await post("/sign-in/social", { provider: "microsoft", idToken: { token } });
        return [response.status, await response.json(), await comeBack("microsoft", token, await start("/sign-in/social", "microsoft"))];
      };
      const [status, body, landing] = await refusal(waits.email);
      assert.deepEqual([status, body], REFUSAL);
      assertRefused(String(landing));
      assert.deepEqual([status, body, landing], await refusal(ordinary.email));
      assert.deepEqual([status, body, landing], await refusal(newAddress()));
      assert.deepEqual(await convert(), { finished: 1, failed: 0 });
    });

    await check("a deletion link waits too, and signing out is always possible", async () => {
      const account = await waitingPerson();
      const ctx = await auth.$context, token = randomUUID(), issued = await sessions(account.id);
      await ctx.internalAdapter.createVerificationValue({ identifier: `delete-account-${token}`, value: account.id, expiresAt: new Date(Date.now() + 3_600_000) });
      const confirm = async () => {
        let status = 0;
        const res = { sendStatus: (sent: number) => { status = sent; }, status: (sent: number) => { status = sent; return res; }, json: () => res };
        await handlerConfirmDeleteUser({ body: { token } } as Request, res as unknown as PageResponse);
        return status;
      };
      await assert.rejects(confirm(), (error: { statusCode?: number; body?: unknown }) => error.statusCode === 423);
      assert.deepEqual([(await server.linked(account.id)).sort(), await sessions(account.id)], [["credential", "google"], issued], "nothing was removed");
      assert.equal((await post("/sign-out", {}, account.token)).status, 200);
      assert.equal(await sessions(account.id), issued - 1, "signed out");
      assert.deepEqual(await convert(), { finished: 1, failed: 0 });
      assert.equal(await confirm(), 200, "the same link works");
      assert.equal(await row(account.id), undefined);
    });

    await check("no background work serves a waiting account", async () => {
      const account = await person();
      await db.insert(t.externalCalendars).values({ provider: "google", userID: account.id, accountID: account.subject, calendarID: account.calendar, externalCalendarID: "primary" });
      await db.insert(t.pushSubscriptions).values({ userID: account.id, endpoint: `https://push.example.test/${randomUUID()}`, p256dh: "x", auth: "x" });
      const [link] = await db.select().from(t.externalCalendars).where(eq(t.externalCalendars.userID, account.id));
      const queued = () => ({
        id: randomUUID(), actorID: bystander.id, mutationID: randomUUID(), position: 0, revision: 1, calendarID: account.calendar,
        externalCalendarLinkID: link.id, provider: "google", userID: account.id, accountID: account.subject, externalCalendarID: "primary", action: "update" as const,
      });
      const event = { ...queued(), eventID: randomUUID(), payload: {} as typeof t.eventOutbox.$inferInsert.payload };
      const task = { ...queued(), taskID: randomUUID(), providerAccessRevision: 0, payload: {} as typeof t.taskOutbox.$inferInsert.payload };
      const move = {
        id: randomUUID(), actorID: account.id, calendarID: account.calendar, linkID: link.id, eventID: randomUUID(), masterID: "master",
        status: "running" as const, journal: {} as typeof t.outlookMoves.$inferInsert.journal, expiresAt: new Date(),
      };
      await db.insert(t.eventOutbox).values(event);
      await db.insert(t.taskOutbox).values(task);
      await db.insert(t.outlookMoves).values(move);
      const work = [event.id, task.id, move.id];
      const due = async () => {
        const { candidates } = await t.getSyncWorkCandidates({ limit: 1000, families: ["event-delivery", "task-delivery", "outlook-move"] });
        const listed = [...await t.getDueEventOutboxIDs(1000), ...await t.getDueTaskOutboxIDs(1000), ...await t.pendingOutlookMoves()].map(({ id }) => id);
        return [listed, candidates.map(({ hostRef }) => hostRef.id)].map((ids) => work.filter((id) => ids.includes(id)));
      };
      const served = async () => [(await t.getExternalSyncUserIDs()).includes(account.id), (await t.getPushSubscriptionsByUser()).has(account.id), ...await due()];
      assert.deepEqual(await served(), [true, true, work, work]);
      await mark(account.id);
      assert.deepEqual(await served(), [false, false, [], []]);
      assert.deepEqual([await t.claimEventOutbox(event.id), await t.claimTaskOutbox(task.id), await t.claimOutlookMove(move.id)],
        [undefined, undefined, undefined], "nothing is sent, however it is asked for");
      assert.deepEqual(await convert(), { finished: 1, failed: 0 });
    });

    await check("a sign-in during the conversion is refused, and works once it is over", async () => {
      const account = await waitingPerson();
      const { email, subject } = account;
      const signIn = async () => answer(await post("/sign-in/social", { provider: "google", idToken: { token: idToken("google", { email, email_verified: true }, subject) } }));
      const { conversion } = await holding("SELECT 1 FROM calendar_invites WHERE calendar_id = $1 FOR UPDATE", [account.calendar], async () => {
        const conversion = convert();
        await waiting(1);
        assert.deepEqual(await signIn(), LOCKED);
        await locked(account);
        await usable(bystander);
        // Wrapped, because the lock must be released before the conversion can end.
        return { conversion };
      });
      assert.deepEqual(await conversion, { finished: 1, failed: 0 });
      await usable(account);
      assert.equal((await signIn())[0], 200);
    });

    await check("other people's access ends for every account, also for one that fails later", async () => {
      const broken = await waitingPerson(), healthy = await waitingPerson(), guest = await makeUser();
      const invites: string[] = [];
      for (const { calendar } of [broken, healthy]) {
        await db.insert(t.calendarMembers).values({ userID: guest.id, calendarID: calendar, role: "editor" });
        const [invite] = await db.select().from(t.calendarInvites).where(eq(t.calendarInvites.calendarID, calendar));
        invites.push(invite.id);
      }
      const failures: string[] = [];
      await failing("user", `NEW.id IN ('${broken.id}', '${healthy.id}') AND NEW.home_server IS NULL`, async () => {
        assert.deepEqual(await t.finishMemberConversions((id) => { failures.push(id); }), { finished: 0, failed: 2 });
      });
      assert.deepEqual(failures.sort(), [broken.id, healthy.id].sort());
      assert.equal(await db.$count(t.calendarMembers, eq(t.calendarMembers.userID, guest.id)), 0);
      for (const invite of invites) await assert.rejects(t.joinCalendarFromInvite(guest.id, invite), /Invite not found/);
      await locked(broken);
      assert.deepEqual(await convert(), { finished: 2, failed: 0 });
      await usable(broken);
    });

    await check("an account that always fails stays locked and is retried; the others are finished beside it", async () => {
      const broken = await waitingPerson(), healthy = [await waitingPerson(), await waitingPerson(), await waitingPerson()];
      const next = readLog();
      await failing("user", `NEW.id = '${broken.id}' AND NEW.home_server IS NULL`, async () => {
        await runMemberConversions(1);
        const { level, userId, error } = await next("auth.member_conversion.failed");
        assert.deepEqual([level, userId], ["error", broken.id]);
        assert.match(String((error as { cause?: unknown }).cause), /injected failure/);
        assert.deepEqual(await next("auth.member_conversion.completed"), { level: "info", finished: 3, failed: 1 });
        for (const account of healthy) await usable(account);
        await locked(broken);
        assert.deepEqual(await next("auth.member_conversion.completed"), { level: "info", finished: 0, failed: 1 }, "the retry");
      });
      let last = await next("auth.member_conversion.completed");
      while (last.failed) last = await next("auth.member_conversion.completed");
      assert.deepEqual(last, { level: "info", finished: 1, failed: 0 });
      await usable(broken);
    });

    await check("a very large account does not hold up the server", async () => {
      const large = await person();
      const mirror = await t.createCalendar({ creatorID: large.id, name: "Mirror", color: "#000000" });
      await db.insert(t.externalCalendars).values({ provider: "google", userID: large.id, accountID: large.subject, calendarID: mirror.id, externalCalendarID: "primary" });
      await db.execute(sql`with made as (insert into events(id,creator_id,name,color,start_at,end_at,organizer,origin_calendar_id)
        select gen_random_uuid(),${large.id},'Event','#000000',now(),now(),'',${mirror.id} from generate_series(1,${LARGE}::int) returning id)
        insert into calendar_events(event_id,calendar_id) select id,${mirror.id} from made`);
      await mark(large.id);
      let running = true, served = 0;
      const conversion = convert().finally(() => { running = false; });
      while (running) {
        await usable(bystander);
        served += 1;
        const [status] = await api(large.token);
        assert.ok(status === 423 || !running || (await row(large.id)).homeServer === null, `answered ${status} while waiting`);
      }
      assert.deepEqual(await conversion, { finished: 1, failed: 0 });
      assert.ok(served > 10, `the server answered another person only ${served} times meanwhile`);
      assert.equal(await db.$count(t.events, eq(t.events.creatorID, large.id)), 0);
      await usable(large);
    });

    await check("the origin server of a former member is never shown", async () => {
      const account = await person();
      const signedIn = await post("/sign-in/email", { email: account.email, password: PASSWORD });
      assert.doesNotMatch(await signedIn.text() + await (await getSession(account.token)).text(), /homeServer|home_server/);
    });

    await check("the landing page names the wait", async () => {
      const page = { status: 0, html: "" };
      const response = {
        status(status: number) { page.status = status; return response; },
        type: () => response,
        send(html: string) { page.html = html; return response; },
      };
      handlerEmailVerifiedPage({ query: { error: "ACCOUNT_NOT_READY" } } as unknown as Request, response as unknown as PageResponse);
      assert.equal(page.status, 423);
      assert.ok(page.html.includes(MESSAGE));
    });

    // Last: this process stays a server that stops.
    await check("a server that stops leaves a waiting account to the next one", async () => {
      const account = await waitingPerson();
      stopHere();
      await runMemberConversions();
      await locked(account);
    });
  } finally {
    logger.sink = undefined;
    listener.closeAllConnections();
    listener.close();
    await close();
    await cleanUp();
  }
  finish("member conversions");
}
main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
