// The proof of an account's address deletes its provider accounts while the
// user stays, and must give their grants back to the providers. (The other
// such place, a provider account linked across a proof, is in
// proof_race.integration.test.ts, which has the locks to stage it.)
// Real Better Auth routes and PostgreSQL; the providers are replaced at `fetch`.
//
// Run: ENVIRONMENT=test DATABASE_URL=... tsx src/handlers/provider_access_on_proof.integration.test.ts
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { setUp } from "./social_account.fixture";

const GOOGLE_REVOKE = "https://oauth2.googleapis.com/revoke";

// A wait that nothing resolves would end the process quietly with code 0.
let finished = false;
process.on("exit", (code) => {
  if (code === 0 && !finished) {
    console.error("the test ended before it finished: a withdrawal it waited for never happened");
    process.exitCode = 1;
  }
});

async function main() {
  const server = await setUp();
  const { makeUser, post, linked, cleanUp, mailTo, db, tables: t } = server;
  const { logger } = await import("@musubi/config");
  const { registerAccountDeletionWithdrawal } = await import("../provider_access");
  registerAccountDeletionWithdrawal();

  // Google's revocation endpoint, in front of the fixture's providers.
  const revoked: { token: string | null; rowsLeft: number }[] = [];
  let watch: { provider: string; accountId: string } | undefined;
  const fixtureFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === GOOGLE_REVOKE) {
      const rowsLeft = watch
        ? (await db.select().from(t.account).where(eq(t.account.accountId, watch.accountId))).length
        : -1;
      revoked.push({ token: new URLSearchParams(String(init?.body)).get("token"), rowsLeft });
      return new Response(null, { status: 200 });
    }
    return fixtureFetch(input, init);
  }) as typeof fetch;

  // The withdrawal runs behind the request. Its log record says it is over.
  let waiting: ((outcome: string) => void)[] = [];
  const outcomes: string[] = [];
  logger.sink = (_level, message, fields) => {
    if (message !== "provider_access.withdrawal") return;
    const outcome = `${String(fields.provider)}:${String(fields.outcome)}:${String(fields.reason)}`;
    outcomes.push(outcome);
    waiting.shift()?.(outcome);
  };
  const nextOutcome = () => new Promise<string>((resolve) => waiting.push(resolve));

  const proveByCode = async (email: string) => {
    const sent = await post("/email-otp/send-verification-otp", { email, type: "email-verification" });
    assert.equal(sent.status, 200, await sent.clone().text());
    const otp = /^(\d{6}) is your/.exec(mailTo(email, /is your Musubi code/).subject)![1];
    const proved = await post("/email-otp/verify-email", { email, otp });
    assert.equal(proved.status, 200, await proved.clone().text());
  };

  try {
    // ── The proof of an address deletes the provider accounts ─────────────
    {
      const person = await makeUser(false);
      const googleSubject = randomUUID();
      watch = { provider: "google", accountId: googleSubject };
      await db.insert(t.account).values({ id: randomUUID(), userId: person.id, providerId: "google", accountId: googleSubject, refreshToken: "1//refresh-unproved", accessToken: "ya29.unproved" });
      const over = nextOutcome();
      await proveByCode(person.email);
      assert.deepEqual(await linked(person.id), []);
      assert.equal(await over, "google:withdrawn:accounts_removed");
      // Asked once, with the refresh token, after the row was gone.
      assert.deepEqual(revoked, [{ token: "1//refresh-unproved", rowsLeft: 0 }]);
    }

    // ── A Google account another user also uses keeps its grant ───────────
    {
      const person = await makeUser(false);
      const neighbour = await makeUser(true);
      const sharedSubject = randomUUID();
      watch = undefined;
      for (const userId of [person.id, neighbour.id]) {
        await db.insert(t.account).values({ id: randomUUID(), userId, providerId: "google", accountId: sharedSubject, refreshToken: `1//refresh-${userId}` });
      }
      revoked.length = 0;
      const over = nextOutcome();
      await proveByCode(person.email);
      assert.equal(await over, "google:shared:accounts_removed");
      assert.deepEqual(revoked, []);
      assert.deepEqual(await linked(neighbour.id), ["google"]);
    }

    assert.equal(outcomes.length, 2);
  } finally {
    logger.sink = undefined;
    globalThis.fetch = fixtureFetch;
    await cleanUp();
  }
  finished = true;
  console.log("provider access on address proof: OK");
}

void main().then(
  () => process.exit(0),
  (error) => {
    console.error(error);
    process.exit(1);
  },
);
