import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { databaseLocks } from "./database_locks.fixture";
import { ORIGIN, checks, setUp } from "./social_account.fixture";

// What the previous user of an unconfirmed account does while its address is
// being proved. The database's own locks put the requests in order, so every
// run meets the same moment.

const OLD_PASSWORD = "password-before-proof";
const NEW_PASSWORD = "password-after-proof";
const REFUSED = [401, "SIGN_IN_AGAIN"];
const hidesAccounts = process.env.REQUIRE_EMAIL_VERIFICATION === "true";

async function main() {
  const server = await setUp();
  const { newAddress, findUser, idToken, send, post, start, linked, sessions, newSession, cleanUp, mailTo, linkIn, db, tables: t } = server;
  const { check, finish } = checks();
  const { holding, waiting, failing, close } = databaseLocks();

  /** Runs with this process's clock moved, as on another machine; the database keeps its own. */
  async function withClock(offsetMs: number, run: () => Promise<unknown>) {
    const RealDate = Date;
    globalThis.Date = class extends RealDate {
      constructor(...values: [] | [string | number | Date]) { super(values.length ? values[0] : RealDate.now() + offsetMs); }
      static now() { return RealDate.now() + offsetMs; }
    } as DateConstructor;
    try { await run(); } finally { globalThis.Date = RealDate; }
  }
  const answer = async (response: Response) => [response.status, (await response.json() as { code?: string }).code];
  const userOf = async (id: string) => (await db.select().from(t.user).where(eq(t.user.id, id)))[0];
  const signIn = (email: string, password: string) => post("/sign-in/email", { email, password });
  const microsoft = (email: string, subject: string) => ({ provider: "microsoft", idToken: { token: idToken("microsoft", { email }, subject) } });

  /** An unconfirmed account with a password, a connected Microsoft account and a session. */
  async function squat() {
    const email = newAddress();
    assert.equal((await post("/sign-up/email", { email, password: OLD_PASSWORD, name: "Somebody" })).status, 200);
    const { id } = (await findUser(email))!;
    const subject = randomUUID();
    await db.insert(t.account).values({ id: randomUUID(), userId: id, providerId: "microsoft", accountId: subject });
    return { id, email, subject, token: await newSession(id) };
  }
  type Squat = Awaited<ReturnType<typeof squat>>;
  async function confirmation(email: string) {
    await post("/send-verification-email", { email });
    const link = linkIn(mailTo(email, /Confirm your email/).html, "/verify-email");
    return () => send(link.pathname + link.search);
  }
  async function reset(email: string) {
    await post("/request-password-reset", { email });
    const token = linkIn(mailTo(email, /Reset your password/).html, "/reset-password").searchParams.get("token");
    return () => post("/reset-password", { token, newPassword: NEW_PASSWORD });
  }
  /** The proof reaches the held lock first, the other request waits behind it; then both go on. */
  async function behind<T>(sql: string, values: string[], prove: () => Promise<Response>, other: () => Promise<T>) {
    const { proof, late } = await holding(sql, values, async () => {
      const first = prove();
      await waiting(1);
      const second = other();
      second.catch(() => undefined); // Reported where it is awaited, after the proof.
      await waiting(2);
      // Wrapped, because the lock must be released before either can answer.
      return { proof: { response: first }, late: { response: second } };
    });
    const proved = await proof.response;
    assert.ok(proved.status === 200 || proved.status === 302, `proof answered ${proved.status}`);
    return late.response;
  }
  const overtake = <T>(id: string, prove: () => Promise<Response>, other: () => Promise<T>) =>
    behind(`SELECT 1 FROM "user" WHERE id = $1 FOR UPDATE`, [id], prove, other);

  try {
    // Better Auth answers for a failed link, and for a provider account gone meanwhile, in its own words.
    const inFlight: { name: string; overtaken: unknown[]; storing: unknown[]; begin: (account: Squat) => Promise<Response> }[] = [
      { name: "provider sign-in", overtaken: REFUSED, storing: [401, "OAUTH_LINK_ERROR"], begin: ({ email, subject }) => post("/sign-in/social", microsoft(email, subject)) },
      { name: "link of a provider", overtaken: [417, "LINKING_FAILED"], storing: [417, "LINKING_FAILED"], begin: ({ email, token }) => post("/link-social", microsoft(email, randomUUID()), token) },
    ];
    for (const { name, overtaken: refusal, begin } of inFlight) {
      await check(`a ${name} overtaken by a confirmation leaves nothing behind`, async () => {
        const account = await squat();
        const refused = await overtake(account.id, await confirmation(account.email), () => begin(account));
        assert.deepEqual(await answer(refused), refusal);
        assert.deepEqual(await linked(account.id), ["credential"]);
        // The one session is the owner's, from the confirmation itself.
        assert.equal(await sessions(account.id), 1);
      });
    }
    await check("a password sign-in overtaken by a reset leaves no session", async () => {
      if (hidesAccounts) return; // Such a server refuses the sign-in before any proof.
      const account = await squat();
      const refused = await overtake(account.id, await reset(account.email), () => signIn(account.email, OLD_PASSWORD));
      assert.deepEqual(await answer(refused), REFUSED);
      assert.equal(await sessions(account.id), 0);
      assert.equal((await signIn(account.email, NEW_PASSWORD)).status, 200);
    });
    for (const { name, storing: refusal, begin } of inFlight) {
      await check(`a ${name} begun while the proof is being stored leaves nothing behind`, async () => {
        const account = await squat();
        const prove = await confirmation(account.email);
        const late = await behind("LOCK TABLE verification IN SHARE MODE", [], prove, () => begin(account));
        assert.deepEqual(await answer(late), refusal);
        assert.deepEqual(await linked(account.id), ["credential"]);
        assert.equal(await sessions(account.id), 1);
      });
    }
    await check("a link through the provider's page begun before the proof attaches nothing", async () => {
      const account = await squat();
      const begun = await start("/link-social", "microsoft", {}, account.token);
      await (await confirmation(account.email))();
      const landed = await server.comeBack("microsoft", idToken("microsoft", { email: account.email }), begun);
      assert.match(landed, /error=/);
      assert.deepEqual(await linked(account.id), ["credential"]);
    });
    for (const path of ["/sign-in/social", "/link-social"]) {
      await check(`a return from the provider's page (${path}) overtaken by a confirmation lands on the error page`, async () => {
        const account = await squat();
        const begun = await start(path, "microsoft", { errorCallbackURL: `${ORIGIN}/failed?error=oauth` }, path === "/link-social" ? account.token : undefined);
        const subject = path === "/link-social" ? randomUUID() : account.subject;
        const landed = new URL(await overtake(account.id, await confirmation(account.email),
          () => server.comeBack("microsoft", idToken("microsoft", { email: account.email }, subject), begun)));
        assert.equal(landed.pathname, "/failed");
        assert.deepEqual(landed.searchParams.getAll("error"), ["oauth", "SIGN_IN_AGAIN"]);
        assert.deepEqual(await linked(account.id), ["credential"]);
        assert.equal(await sessions(account.id), 1);
      });
    }
    await check("a Google account linked across a confirmation is deleted again and its grant given back", async () => {
      const { logger } = await import("@musubi/config");
      const { registerAccountDeletionWithdrawal } = await import("../provider_access");
      registerAccountDeletionWithdrawal();
      const account = await squat();
      const subject = randomUUID();
      // Google's revocation endpoint, in front of the fixture's providers.
      const revoked: { token: string | null; rowsLeft: number }[] = [];
      const fixtureFetch = globalThis.fetch;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input instanceof Request ? input.url : input) !== "https://oauth2.googleapis.com/revoke") return fixtureFetch(input, init);
        const rowsLeft = (await db.select().from(t.account).where(eq(t.account.accountId, subject))).length;
        revoked.push({ token: new URLSearchParams(String(init?.body)).get("token"), rowsLeft });
        return new Response(null, { status: 200 });
      }) as typeof fetch;
      // The withdrawal runs behind the request; its log record says it is over.
      const over = new Promise<string>((resolve) => {
        logger.sink = (_level, message, fields) => {
          // The proof's own removal of the Microsoft account reports too; this waits for Google's.
          if (message === "provider_access.withdrawal" && fields.provider === "google") resolve(`${String(fields.outcome)}:${String(fields.reason)}`);
        };
      });
      try {
        const begun = await start("/link-social", "google", { errorCallbackURL: `${ORIGIN}/failed?error=oauth` }, account.token);
        const landed = new URL(await overtake(account.id, await confirmation(account.email),
          () => server.comeBack("google", idToken("google", { email: account.email, email_verified: true }, subject), begun)));
        assert.deepEqual(landed.searchParams.getAll("error"), ["oauth", "SIGN_IN_AGAIN"]);
        assert.deepEqual(await linked(account.id), ["credential"]);
        // The grant Google had just issued, withdrawn after its row was deleted
        // again. The Microsoft account the proof removed has nothing to withdraw.
        assert.equal(await over, "withdrawn:accounts_removed");
        assert.deepEqual(revoked, [{ token: "refresh", rowsLeft: 0 }]);
      } finally {
        logger.sink = undefined;
        globalThis.fetch = fixtureFetch;
      }
    });
    await check("a proof on an instance whose clock is ahead does not refuse later sign-ins", async () => {
      const account = await squat();
      const prove = await confirmation(account.email);
      await withClock(30_000, prove);
      assert.equal((await signIn(account.email, OLD_PASSWORD)).status, 200);
    });
    await check("a change of address requested before the proof on an instance whose clock is ahead does not apply", async () => {
      const account = await squat();
      const elsewhere = newAddress();
      const prove = await confirmation(account.email);
      await withClock(30_000, async () => {
        assert.equal((await post("/change-email", { newEmail: elsewhere }, account.token)).status, 200);
      });
      await prove();
      const link = linkIn(mailTo(elsewhere, /Confirm your email/).html, "/verify-email");
      await withClock(30_000, async () => {
        assert.match((await send(link.pathname + link.search)).headers.get("location")!, /error=INVALID_TOKEN/);
      });
      assert.equal((await userOf(account.id)).email, account.email);
    });
    for (const ahead of [5_000, 30_000]) {
      await check(`a change of address sent by an instance ${ahead / 1000} s ahead and opened on another one does not apply`, async () => {
        const account = await squat();
        const elsewhere = newAddress();
        const prove = await confirmation(account.email);
        await withClock(ahead, async () => {
          assert.equal((await post("/change-email", { newEmail: elsewhere }, account.token)).status, 200);
        });
        await prove();
        const link = linkIn(mailTo(elsewhere, /Confirm your email/).html, "/verify-email");
        assert.match((await send(link.pathname + link.search)).headers.get("location")!, /error=INVALID_TOKEN/);
        assert.equal((await userOf(account.id)).email, account.email);
      });
    }
    await check("right after the proof its owner signs in and connects accounts", async () => {
      const account = await squat();
      await (await confirmation(account.email))();
      const response = await signIn(account.email, OLD_PASSWORD);
      assert.equal(response.status, 200);
      const { token } = await response.json() as { token: string };
      assert.equal((await post("/link-social", microsoft(account.email, randomUUID()), token)).status, 200);
      assert.deepEqual((await linked(account.id)).sort(), ["credential", "microsoft"]);
    });

    await check("a reset whose proof fails does not store the new password", async () => {
      const account = await squat();
      const run = await reset(account.email);
      await failing("verification", `NEW.identifier = 'address-proof:${account.id}'`, async () => {
        assert.equal((await run()).status, 500);
      });
      assert.equal((await userOf(account.id)).emailVerified, false);
      assert.equal((await signIn(account.email, NEW_PASSWORD)).status, 401);
    });
    await check("a reset that fails after its proof leaves no password, and the next one works", async () => {
      const account = await squat();
      const run = await reset(account.email);
      await failing("account", `NEW.user_id = '${account.id}' AND NEW.password IS NOT NULL`, async () => {
        assert.equal((await run()).status, 500);
      });
      assert.equal((await userOf(account.id)).emailVerified, true);
      assert.deepEqual(await linked(account.id), ["credential"]);
      assert.equal(await sessions(account.id), 0);
      assert.equal((await signIn(account.email, OLD_PASSWORD)).status, 401);
      assert.equal((await (await reset(account.email))()).status, 200);
      assert.equal((await signIn(account.email, NEW_PASSWORD)).status, 200);
    });
  } finally {
    await cleanUp();
    await close();
  }
  finish("proof race");
}

main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
