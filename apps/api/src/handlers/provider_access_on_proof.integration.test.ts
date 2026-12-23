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
import { checks, setUp } from "./social_account.fixture";
import { watchWithdrawals } from "./provider_withdrawal.fixture";

async function main() {
  const server = await setUp();
  const { makeUser, post, linked, sessions, newSession, cleanUp, mailTo, db, tables: t } = server;
  const { check, finish } = checks();
  const seen = await watchWithdrawals(server);
  const { withdrawRemovedProviderAccounts } = await import("../provider_access");

  const sendCode = async (email: string) => {
    const sent = await post("/email-otp/send-verification-otp", { email, type: "email-verification" });
    assert.equal(sent.status, 200, await sent.clone().text());
    return /^(\d{6}) is your/.exec(mailTo(email, /is your Musubi code/).subject)![1];
  };
  const useCode = (email: string, otp: string) => post("/email-otp/verify-email", { email, otp });
  const proveByCode = async (email: string) => {
    const proved = await useCode(email, await sendCode(email));
    assert.equal(proved.status, 200, await proved.clone().text());
  };
  const google = (userId: string, accountId: string, refreshToken: string, accessToken?: string) =>
    db.insert(t.account).values({ id: randomUUID(), userId, providerId: "google", accountId, refreshToken, accessToken });
  const userRow = async (id: string) => (await db.select().from(t.user).where(eq(t.user.id, id)))[0];
  const outcome = async () => {
    const { provider, outcome, reason } = await seen.next("provider_access.withdrawal");
    return `${String(provider)}:${String(outcome)}:${String(reason)}`;
  };

  try {
    await check("a proof deletes the Google account and withdraws its grant once, after the row is gone", async () => {
      const person = await makeUser(false);
      const subject = randomUUID();
      await google(person.id, subject, "1//refresh-unproved", "ya29.unproved");
      seen.begin(subject);
      await proveByCode(person.email);
      assert.deepEqual(await linked(person.id), []);
      assert.equal(await outcome(), "google:withdrawn:accounts_removed");
      // With the refresh token, which ends the whole grant.
      assert.deepEqual(seen.revoked, [{ token: "1//refresh-unproved", rowsLeft: 0 }]);
    });

    await check("a Google account another user is linked to keeps its grant", async () => {
      const person = await makeUser(false);
      const neighbour = await makeUser(true);
      const subject = randomUUID();
      for (const userId of [person.id, neighbour.id]) await google(userId, subject, `1//refresh-${userId}`);
      seen.begin(subject);
      await proveByCode(person.email);
      assert.equal(await outcome(), "google:shared:accounts_removed");
      assert.deepEqual(seen.revoked, []);
      assert.deepEqual(await linked(neighbour.id), ["google"]);
    });

    // A member from another server whom a sign-in had reached: the upgrade makes
    // the row a local account and finishes it. Its Google account is how the
    // person signs in, so it stays, and so does its grant. The first proof of
    // the address then makes the account its owner's and deletes the Google
    // account as for any other; only then is the grant withdrawn.
    await check("a former member keeps its Google grant through the conversion and loses it at the proof", async () => {
      const person = await makeUser(false);
      const subject = randomUUID();
      await google(person.id, subject, "1//refresh-member");
      await newSession(person.id);
      // A member of yet another server holds the same address as contact data.
      const memberId = `fed_${randomUUID()}`;
      await db.insert(t.user).values({ id: memberId, name: "Member", email: `${memberId}@federated.invalid`, contactEmail: person.email, isExternal: true, homeServer: "https://other.example.test" });
      // As migration 0088 leaves the row.
      await db.update(t.user).set({ homeServer: "https://home.example.test" }).where(eq(t.user.id, person.id));
      seen.begin(subject);

      // While the account waits, a proof is refused and deletes nothing.
      const code = await sendCode(person.email);
      assert.equal((await useCode(person.email, code)).status, 423);
      assert.deepEqual(await linked(person.id), ["google"]);

      const finished = await t.finishMemberConversions((_id, error) => { throw error; });
      assert.equal(finished.failed, 0);
      assert.deepEqual([(await userRow(person.id)).homeServer, (await userRow(person.id)).isExternal], [null, false]);
      assert.deepEqual(await linked(person.id), ["google"]);
      assert.equal(await sessions(person.id), 1);
      // Nothing was deleted, so nothing was started and Google was not asked.
      assert.deepEqual([seen.records, seen.revoked], [[], []]);

      // The code that was refused works now, as the person was told.
      const proved = await useCode(person.email, code);
      assert.equal(proved.status, 200, await proved.clone().text());
      const row = await userRow(person.id);
      assert.deepEqual([row.emailVerified, row.isExternal, row.homeServer], [true, false, null]);
      assert.equal((await userRow(memberId)).contactEmail, null);
      assert.deepEqual(await linked(person.id), []);
      assert.equal(await outcome(), "google:withdrawn:accounts_removed");
      assert.deepEqual(seen.revoked, [{ token: "1//refresh-member", rowsLeft: 0 }]);
    });

    await check("a withdrawal is on record before the provider is asked, so one cut short is not unseen", async () => {
      const person = await makeUser(false);
      const subject = randomUUID();
      await google(person.id, subject, "1//refresh-held");
      seen.begin(subject);
      const answer = seen.holdGoogle();
      try {
        await proveByCode(person.email);
        // The proof has answered while Google still has not.
        assert.deepEqual(await seen.next("provider_access.withdrawal_started"),
          { event: "provider_access.withdrawal_started", reason: "accounts_removed", grants: 1, providers: ["google"] });
        assert.deepEqual(seen.records.filter(({ event }) => event === "provider_access.withdrawal"), []);
      } finally {
        answer();
      }
      assert.equal(await outcome(), "google:withdrawn:accounts_removed");
    });

    await check("a failure before any provider is asked is logged with its kind and nothing of the tokens", async () => {
      seen.begin();
      // PostgreSQL refuses a NUL in text, so the look for other rows fails.
      withdrawRemovedProviderAccounts([{ providerId: "google", accountId: "a\0b", refreshToken: "1//refresh-secret" }]);
      const failed = await seen.next("provider_access.collect_failed");
      assert.deepEqual(Object.keys(failed).sort(), ["error", "event", "reason"]);
      assert.equal(failed.reason, "accounts_removed");
      assert.match(String(failed.error), /^[A-Za-z]*Error$|^error$/);
      assert.ok(!JSON.stringify(seen.records).includes("refresh-secret"));
      assert.deepEqual(seen.revoked, []);
    });
  } finally {
    seen.stop();
    await cleanUp();
  }
  finish("provider access on address proof");
}

void main().then(
  () => process.exit(0),
  (error) => {
    console.error(error);
    process.exit(1);
  },
);
