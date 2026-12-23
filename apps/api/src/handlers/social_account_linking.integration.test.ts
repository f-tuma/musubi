import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { assertRefused, CALLBACK, checks, REFUSAL, setUp, type Claims, type Provider } from "./social_account.fixture";

// Which provider identities may join an existing local account or create one.

async function main() {
  const {
    newAddress, makeUser, findUser, idToken, send, post, start, comeBack, roundTrip, linked, sessions, assertUntouched,
    cleanUp, newSession, accountsOf, mails, db, tables: { account, session },
  } = await setUp();
  const { check, finish } = checks();

  const unverified: [Provider, string, Claims][] = [
    ["microsoft", "no verification claim", {}],
    ["microsoft", "email_verified=false", { email_verified: false }],
    ["microsoft", "another address verified", { verified_primary_email: ["other@example.test"] }],
    ["microsoft", "email_verified as the text false", { email_verified: "false" }],
    ["google", "no verification claim", {}],
    ["google", "email_verified=false", { email_verified: false }],
    ["apple", "no verification claim", {}],
    ["apple", "email_verified=false", { email_verified: "false" }],
  ];
  const verified: [Provider, (email: string) => Claims][] = [
    ["microsoft", () => ({ email_verified: true })],
    ["microsoft", (email) => ({ verified_primary_email: [email] })],
    ["microsoft", (email) => ({ verified_secondary_email: [email] })],
    ["microsoft", () => ({ email_verified: "true" })],
    ["google", () => ({ email_verified: true })],
    ["google", () => ({ email_verified: "true" })],
    ["apple", () => ({ email_verified: true })],
    ["apple", () => ({ email_verified: "true" })],
  ];

  try {
    for (const [provider, name, claims] of unverified) {
      await check(`${provider} sign-in by id token, ${name}: refused`, async () => {
        const owner = await makeUser();
        const response = await post("/sign-in/social", { provider, idToken: { token: idToken(provider, { email: owner.email, ...claims }) } });
        await assertUntouched(owner.id);
        assert.deepEqual([response.status, await response.json()], REFUSAL);
      });
      await check(`${provider} sign-in by redirect, ${name}: refused`, async () => {
        const owner = await makeUser();
        const location = await roundTrip("/sign-in/social", provider, idToken(provider, { email: owner.email, ...claims }));
        await assertUntouched(owner.id);
        assertRefused(location);
      });
    }
    for (const [provider, name, claims] of unverified) {
      await check(`${provider} sign-up, ${name}: no account is created`, async () => {
        const [email, other] = [newAddress(), newAddress()];
        const response = await post("/sign-in/social", { provider, idToken: { token: idToken(provider, { email, ...claims }) } });
        assert.deepEqual([response.status, await response.json()], REFUSAL);
        assertRefused(await roundTrip("/sign-in/social", provider, idToken(provider, { email: other, ...claims })));
        assert.equal(await findUser(email), undefined);
        assert.equal(await findUser(other), undefined);
        assert.ok(!mails.some((mail) => mail.to === email || mail.to === other), "the owner of the address was mailed");
      });
    }
    await check("a refusal does not tell whether the address has an account", async () => {
      const addresses = [newAddress(), (await makeUser()).email, (await makeUser(false)).email];
      for (const email of addresses) {
        const response = await post("/sign-in/social", { provider: "microsoft", idToken: { token: idToken("microsoft", { email }) } });
        assert.deepEqual([response.status, await response.json()], REFUSAL);
      }
      const landings = [];
      for (const email of addresses) landings.push(await roundTrip("/sign-in/social", "microsoft", idToken("microsoft", { email })));
      assert.equal(new Set(landings).size, 1, landings.join(" "));
    });
    await check("the phone's request, unverified address: refused", async () => {
      const owner = await makeUser();
      const response = await send("/api/auth/sign-in/social", {
        body: { provider: "microsoft", idToken: { token: idToken("microsoft", { email: owner.email }) } },
        headers: { "expo-origin": "musubi://" },
      });
      await assertUntouched(owner.id);
      assert.deepEqual([response.status, await response.json()], REFUSAL);
    });
    await check("an account attached earlier keeps signing in without a verified address", async () => {
      const owner = await makeUser();
      const subject = randomUUID();
      await db.insert(account).values({ id: randomUUID(), userId: owner.id, providerId: "microsoft", accountId: subject });
      const token = idToken("microsoft", { email: owner.email }, subject);
      assert.equal((await post("/sign-in/social", { provider: "microsoft", idToken: { token } })).status, 200);
      assert.equal(await roundTrip("/sign-in/social", "microsoft", token), CALLBACK);
      assert.equal(await sessions(owner.id), 2);
    });
    await check("client-supplied link state does not make a sign-in explicit", async () => {
      const owner = await makeUser();
      const location = await roundTrip("/sign-in/social", "microsoft", idToken("microsoft", { email: owner.email }),
        { additionalData: { link: { userId: owner.id, email: owner.email } } });
      await assertUntouched(owner.id);
      assertRefused(location);
    });
    for (const [provider, claims] of verified) {
      const name = Object.entries(claims("")).map(([key, value]) => `${key} (${typeof value})`).join();
      await check(`${provider} sign-in by id token, ${name}: joins the account`, async () => {
        const owner = await makeUser();
        const response = await post("/sign-in/social", { provider, idToken: { token: idToken(provider, { email: owner.email, ...claims(owner.email) }) } });
        assert.equal(response.status, 200, await response.text());
        assert.deepEqual(await linked(owner.id), [provider]);
        assert.equal(await sessions(owner.id), 1);
      });
      await check(`${provider} sign-in by redirect, ${name}: joins the account`, async () => {
        const owner = await makeUser();
        assert.equal(await roundTrip("/sign-in/social", provider, idToken(provider, { email: owner.email, ...claims(owner.email) })), CALLBACK);
        assert.deepEqual(await linked(owner.id), [provider]);
        assert.equal(await sessions(owner.id), 1);
      });
      await check(`${provider} sign-in, ${name}: an unverified local account stays separate`, async () => {
        const owner = await makeUser(false);
        await post("/sign-in/social", { provider, idToken: { token: idToken(provider, { email: owner.email, ...claims(owner.email) }) } });
        await assertUntouched(owner.id);
      });
    }

    for (const [provider, claims] of verified) {
      await check(`${provider} sign-up, ${JSON.stringify(claims("address"))}: creates the account`, async () => {
        const [email, other] = [newAddress(), newAddress()];
        const response = await post("/sign-in/social", { provider, idToken: { token: idToken(provider, { email, ...claims(email) }) } });
        assert.equal(response.status, 200, await response.text());
        assert.equal(await roundTrip("/sign-in/social", provider, idToken(provider, { email: other, ...claims(other) })), CALLBACK);
        for (const address of [email, other]) {
          const created = await findUser(address);
          assert.equal(created?.emailVerified, true);
          assert.deepEqual(await linked(created.id), [provider]);
        }
      });
    }

    // A connection started in settings belongs to one use, one browser and one live session.
    const spoiled: [string, (begun: Awaited<ReturnType<typeof start>>, ownerID: string) => Promise<unknown>][] = [
      ["used before", (begun) => comeBack("microsoft", idToken("microsoft", { email: newAddress() }), { ...begun, cookies: new Map(begun.cookies) })],
      ["finished in another browser", async (begun) => begun.cookies.clear()],
      ["whose session was signed out", (_, ownerID) => db.delete(session).where(eq(session.userId, ownerID))],
      ["whose session expired", (_, ownerID) => db.update(session).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(session.userId, ownerID))],
    ];
    for (const [name, spoil] of spoiled) {
      await check(`connection from settings ${name}: refused`, async () => {
        const owner = await makeUser();
        const begun = await start("/link-social", "microsoft", {}, await newSession(owner.id));
        await spoil(begun, owner.id);
        const before = await linked(owner.id);
        assert.notEqual(await comeBack("microsoft", idToken("microsoft", { email: owner.email }), begun), CALLBACK);
        assert.deepEqual(await linked(owner.id), before);
      });
    }

    // Connecting from settings: the signed-in person chose it, so the address
    // on the Microsoft side needs no verification and may differ.
    for (const differs of [false, true]) {
      const name = differs ? "a different address" : "the same address";
      await check(`microsoft connected from settings with ${name}, then used to sign in`, async () => {
        const owner = await makeUser();
        const bearer = await newSession(owner.id);
        const email = differs ? `outlook-${randomUUID()}@example.test` : owner.email;
        const token = idToken("microsoft", { email });
        const link = () => roundTrip("/link-social", "microsoft", token, { scopes: ["Calendars.ReadWrite", "offline_access"] }, bearer);
        assert.equal(await link(), CALLBACK);
        assert.equal(await link(), CALLBACK, "reconnecting the same account");
        const [row, ...rest] = await accountsOf(owner.id);
        assert.equal(rest.length, 0);
        assert.equal(row.providerId, "microsoft");
        assert.ok(row.refreshToken && row.scope?.includes("Calendars.ReadWrite"));
        const before = await sessions(owner.id);
        assert.equal(await roundTrip("/sign-in/social", "microsoft", token), CALLBACK, "an account already linked keeps signing in");
        assert.equal(await sessions(owner.id), before + 1);
      });
      await check(`microsoft connected by id token with ${name}`, async () => {
        const owner = await makeUser();
        const bearer = await newSession(owner.id);
        const email = differs ? `outlook-${randomUUID()}@example.test` : owner.email;
        const response = await post("/link-social", { provider: "microsoft", idToken: { token: idToken("microsoft", { email }) } }, bearer);
        assert.equal(response.status, 200, await response.text());
        assert.deepEqual(await linked(owner.id), ["microsoft"]);
      });
    }
  } finally {
    await cleanUp();
  }
  finish("social account linking");
}

main().then(() => process.exit(0), (error) => { console.error(error.message); process.exit(1); });
