import assert from "node:assert/strict";
import type { Request, Response as PageResponse } from "express";
import { eq, inArray } from "drizzle-orm";
import { ORIGIN, checks, setUp } from "./social_account.fixture";

// Two sign-ups with one address before anybody proved it: either may be the
// mailbox holder's, so a proof keeps the password only when there was one choice.

const FIRST_PASSWORD = "password-of-the-first";
const SECOND_PASSWORD = "password-of-the-second";
const RESET_PASSWORD = "password-after-reset";
const hidesAccounts = process.env.REQUIRE_EMAIL_VERIFICATION === "true";
const NOTICE = "Your address already has a Musubi account";
const LANDING = "/email-verified";
const LANDING_ENDED = "/email-verified?password=ended";

async function main() {
  const server = await setUp();
  const { newAddress, findUser, send, post, sessions, cleanUp, mails, mailTo, linkIn, db, tables: t } = server;
  const { deleteUserWithCalendarRevisions, noteSecondSignUp } = await import("@musubi/db");
  const { handlerEmailVerifiedPage } = await import("./pages");
  const { check, finish } = checks();

  const signIn = async (email: string, password: string) => (await post("/sign-in/email", { email, password })).status;
  const signUp = (email: string, password: string) => post("/sign-up/email", { email, password, name: "Somebody" });
  async function first() {
    const email = newAddress();
    assert.equal((await signUp(email, FIRST_PASSWORD)).status, 200);
    return { email, id: (await findUser(email))!.id };
  }
  /** Signs up again and returns the subjects of what the mailbox got. */
  async function again(email: string, password = SECOND_PASSWORD) {
    mails.length = 0;
    assert.equal((await signUp(email, password)).status, hidesAccounts ? 200 : 422);
    return mails.filter((mail) => mail.to === email.toLowerCase()).map((mail) => mail.subject);
  }
  async function confirm(email: string, callbackURL?: string) {
    await post("/send-verification-email", { email, callbackURL });
    const link = linkIn(mailTo(email, /Confirm your email/).html, "/verify-email");
    const cookies = new Map<string, string>();
    const response = await send(link.pathname + link.search, { cookies });
    assert.equal(response.status, 302);
    const session = await (await send("/api/auth/get-session", { cookies })).json() as { user: { email: string } } | null;
    assert.equal(session?.user.email, email, "the confirmation did not sign the person in");
    return response.headers.get("location");
  }
  async function confirmByCode(email: string) {
    await post("/email-otp/send-verification-otp", { email, type: "email-verification" });
    const [otp] = mailTo(email, /is your Musubi code/).subject.split(" ");
    assert.equal((await post("/email-otp/verify-email", { email, otp })).status, 200);
  }
  async function reset(email: string) {
    await post("/request-password-reset", { email });
    const token = linkIn(mailTo(email, /Reset your password/).html, "/reset-password").searchParams.get("token");
    assert.equal((await post("/reset-password", { token, newPassword: RESET_PASSWORD })).status, 200);
  }
  const notes = (account: { id: string; email: string }) => db.select().from(t.verification)
    .where(inArray(t.verification.identifier, [`second-sign-up:${account.id}`, `second-sign-up-mail:${account.email}`]));
  const change = (id: string, values: Partial<typeof t.user.$inferInsert>) => db.update(t.user).set(values).where(eq(t.user.id, id));

  try {
    await check("one sign-up keeps its password", async () => {
      const { email } = await first();
      assert.equal(await confirm(email), LANDING);
      assert.equal(await signIn(email, FIRST_PASSWORD), 200);
    });
    await check("a second sign-up ends the first password at the confirmation by link", async () => {
      const { email, id } = await first();
      await again(email);
      assert.equal(await confirm(email), LANDING_ENDED);
      assert.equal(await sessions(id), 1);
      assert.deepEqual([await signIn(email, FIRST_PASSWORD), await signIn(email, SECOND_PASSWORD)], [401, 401]);
      await reset(email);
      assert.deepEqual([await signIn(email, FIRST_PASSWORD), await signIn(email, RESET_PASSWORD)], [401, 200]);
      assert.deepEqual(await db.select().from(t.verification).where(eq(t.verification.identifier, `second-sign-up:${id}`)), []);
    });
    await check("a second sign-up ends the first password at the confirmation by code", async () => {
      const { email } = await first();
      await again(email.toUpperCase());
      await confirmByCode(email);
      assert.equal(await signIn(email, FIRST_PASSWORD), 401);
      await reset(email);
      assert.equal(await signIn(email, RESET_PASSWORD), 200);
    });
    await check("the same password again keeps it, unless another one was tried too", async () => {
      const once = await first();
      await again(once.email, FIRST_PASSWORD);
      assert.equal(await confirm(once.email), LANDING);
      assert.equal(await signIn(once.email, FIRST_PASSWORD), 200);
      const both = await first();
      await again(both.email);
      await again(both.email, FIRST_PASSWORD);
      assert.equal(await confirm(both.email), LANDING_ENDED);
      assert.equal(await signIn(both.email, FIRST_PASSWORD), 401);
    });
    await check("a refused second sign-up changes nothing", async () => {
      const account = await first();
      assert.equal((await signUp(account.email, "short")).status, 400);
      assert.deepEqual(await notes(account), []);
    });
    await check("a second sign-up counts for its own address only", async () => {
      const moved = await first();
      await again(moved.email);
      const email = newAddress();
      await change(moved.id, { email });
      await confirm(email);
      assert.equal(await signIn(email, FIRST_PASSWORD), 200);
    });
    await check("a second sign-up is remembered for years, and not longer than the account", async () => {
      const { email, id } = await first();
      await again(email);
      const remembered = () => db.select().from(t.verification).where(eq(t.verification.identifier, `second-sign-up:${id}`));
      const [row] = await remembered();
      assert.ok(row.expiresAt.getTime() > Date.now() + 9 * 365 * 24 * 60 * 60_000);
      await deleteUserWithCalendarRevisions(id);
      assert.deepEqual(await remembered(), []);
    });
    await check("a confirmed account and a member from another server learn and lose nothing", async () => {
      const account = await first();
      await change(account.id, { emailVerified: true });
      assert.deepEqual(await again(account.email), []);
      // A sign-up cannot reach a member's generated address, so the note is asked for directly.
      await change(account.id, { emailVerified: false, isExternal: true, email: `${account.id}@federated.invalid` });
      assert.equal(await noteSecondSignUp(account.id, { otherPassword: true, mail: true }), null);
      assert.deepEqual(await notes({ id: account.id, email: `${account.id}@federated.invalid` }), []);
      assert.deepEqual(await notes(account), []);
    });
    await check("the mailbox is told at most once an hour", async () => {
      const account = await first();
      const told = hidesAccounts ? [NOTICE] : [];
      assert.deepEqual(await again(account.email), told);
      assert.deepEqual(await again(account.email), []);
      await db.update(t.verification).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(t.verification.identifier, `second-sign-up-mail:${account.email}`));
      assert.deepEqual(await again(account.email), told);
      if (hidesAccounts) assert.match(mailTo(account.email, /already has/).html, /set a new one with “Forgot password”/);
    });
    await check("simultaneous attempts mail once", async () => {
      const { email } = await first();
      mails.length = 0;
      await Promise.all(Array.from({ length: 4 }, () => signUp(email, SECOND_PASSWORD)));
      assert.equal(mails.filter((mail) => mail.subject === NOTICE).length, hidesAccounts ? 1 : 0);
    });
    await check("a mail that could not be sent is sent at the next attempt, and the answer is the same", async () => {
      if (!hidesAccounts) return; // Such a server sends no mail here.
      const { email } = await first();
      mails.push = () => { throw new Error("injected mail failure"); };
      try {
        assert.deepEqual(await again(email), []);
      } finally {
        Reflect.deleteProperty(mails, "push");
      }
      assert.deepEqual(await again(email), [NOTICE]);
    });
    await check("only this server's page is told that the password ended", async () => {
      const { email } = await first();
      await again(email);
      assert.equal(await confirm(email, `${ORIGIN}/calendar`), `${ORIGIN}/calendar`);
      assert.equal(await signIn(email, FIRST_PASSWORD), 401);
    });
    await check("the landing page says what happened", async () => {
      const open = (query: Record<string, string>) => {
        const page = { status: 0, html: "" };
        const response = {
          status(code: number) { page.status = code; return response; },
          type: () => response,
          send(html: string) { page.html = html; return response; },
        };
        handlerEmailVerifiedPage({ query } as unknown as Request, response as unknown as PageResponse);
        return page;
      };
      const [worked, ended, failed] = [open({}), open({ password: "ended" }), open({ error: "INVALID_TOKEN" })];
      assert.equal(worked.status, 200);
      assert.match(worked.html, /<h1>Email confirmed<\/h1>/);
      assert.doesNotMatch(worked.html, /password/i);
      assert.equal(ended.status, 200);
      assert.match(ended.html, /<h1>Email confirmed<\/h1>[^]*neither password works now[^]*Forgot password/);
      assert.equal(failed.status, 400);
      assert.match(failed.html, /<h1>This link no longer works<\/h1>/);
      assert.doesNotMatch(failed.html, /confirmed/);
    });
  } finally {
    await cleanUp();
  }
  finish("second sign-up");
}

main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
