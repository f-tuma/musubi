// Which of Better Auth's routes confirm an address, and that each of them takes
// the provider accounts of the unconfirmed account and gives their grants back.
// The list names every route, so one that an update or a new option adds fails
// here until somebody has read what it does to `emailVerified`.
// Real Better Auth routes and PostgreSQL; the providers are replaced at `fetch`.
//
// Run: ENVIRONMENT=test DATABASE_URL=... tsx src/handlers/proving_routes.integration.test.ts
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { checks, setUp } from "./social_account.fixture";
import { watchWithdrawals } from "./provider_withdrawal.fixture";

const PROVES = ["/verify-email", "/email-otp/verify-email", "/sign-in/email-otp", "/reset-password", "/email-otp/reset-password"] as const;

/** The provider vouches for the address of an account it is already linked to. */
const CONFIRMED_BY_PROVIDER = ["/sign-in/social", "/callback/:id"];

/** Would confirm an address, but the option that opens it is not set. */
const SWITCHED_OFF = "/email-otp/change-email";

/** Confirms no address. A route without a path is only callable inside the server. */
const CONFIRMS_NOTHING = [
  "/account-info", "/change-email", "/change-password", "/delete-user", "/delete-user/callback",
  "/email-otp/check-verification-otp", "/email-otp/request-email-change", "/email-otp/request-password-reset",
  "/email-otp/send-verification-otp", "/error", "/expo-authorization-proxy", "/forget-password/email-otp",
  "/get-access-token", "/get-session", "/link-social", "/list-accounts", "/list-sessions", "/ok",
  "/refresh-token", "/request-password-reset", "/reset-password/:token", "/revoke-other-sessions",
  "/revoke-session", "/revoke-sessions", "/send-verification-email", "/sign-in/email", "/sign-out",
  "/sign-up/email", "/unlink-account", "/update-session", "/update-user", "/verify-password",
  "createVerificationOTP", "getVerificationOTP", "setPassword",
];

async function main() {
  const server = await setUp();
  const { makeUser, post, send, idToken, linked, cleanUp, mailTo, linkIn, db, tables: t } = server;
  const { check, finish } = checks();
  const { auth } = await import("@musubi/auth");
  const seen = await watchWithdrawals(server);

  async function ok(response: Promise<Response>) {
    const answer = await response;
    assert.ok(answer.status === 200 || answer.status === 302, `${answer.status} ${await answer.clone().text()}`);
    assert.ok(!answer.headers.get("location")?.includes("error="), answer.headers.get("location") ?? "");
  }
  async function codeFor(email: string, type: string) {
    await ok(post("/email-otp/send-verification-otp", { email, type }));
    return /^(\d{6}) is your/.exec(mailTo(email, /is your Musubi code/).subject)![1];
  }
  const prove: Record<(typeof PROVES)[number], (email: string) => Promise<void>> = {
    "/verify-email": async (email) => {
      await ok(post("/send-verification-email", { email }));
      const link = linkIn(mailTo(email, /Confirm your email/).html, "/verify-email");
      await ok(send(link.pathname + link.search));
    },
    "/email-otp/verify-email": async (email) =>
      ok(post("/email-otp/verify-email", { email, otp: await codeFor(email, "email-verification") })),
    "/sign-in/email-otp": async (email) =>
      ok(post("/sign-in/email-otp", { email, otp: await codeFor(email, "sign-in") })),
    "/reset-password": async (email) => {
      await ok(post("/request-password-reset", { email }));
      const token = linkIn(mailTo(email, /Reset your password/).html, "/reset-password").searchParams.get("token");
      await ok(post("/reset-password", { token, newPassword: "password-after-proof" }));
    },
    "/email-otp/reset-password": async (email) =>
      ok(post("/email-otp/reset-password", { email, otp: await codeFor(email, "forget-password"), password: "password-after-proof" })),
  };
  const isVerified = async (id: string) => (await db.select().from(t.user).where(eq(t.user.id, id)))[0].emailVerified;
  const link = (userId: string, providerId: string, accountId: string, values: { password?: string; refreshToken?: string } = {}) =>
    db.insert(t.account).values({ id: randomUUID(), userId, providerId, accountId, ...values });

  try {
    await check("every route is on the list", async () => {
      const routes = Object.entries(auth.api).map(([name, endpoint]) => ("path" in endpoint && endpoint.path) || name);
      const listed = [...PROVES, ...CONFIRMED_BY_PROVIDER, SWITCHED_OFF, ...CONFIRMS_NOTHING];
      assert.deepEqual(routes.filter((route) => !listed.includes(route)), [], "read what the new route does to emailVerified and list it");
      assert.deepEqual(listed.filter((route) => !routes.includes(route)), [], "the route is gone");
    });

    for (const route of PROVES) {
      // The order in which a route removes the rows must not matter.
      for (const passwordFirst of [true, false]) {
        await check(`${route}: withdraws every removed grant once, password row ${passwordFirst ? "first" : "last"}`, async () => {
          const person = await makeUser(false);
          const subject = randomUUID();
          const password = () => link(person.id, "credential", person.id, { password: "not-a-hash" });
          if (passwordFirst) await password();
          await link(person.id, "google", subject, { refreshToken: `1//${subject}` });
          await link(person.id, "google", `${subject}-second`, { refreshToken: `1//${subject}-second` });
          if (!passwordFirst) await password();
          seen.begin(subject);
          await prove[route](person.email);
          assert.equal(await isVerified(person.id), true);
          assert.deepEqual((await linked(person.id)).filter((provider) => provider !== "credential"), []);
          for (let grant = 0; grant < 2; grant += 1) {
            const { provider, outcome } = await seen.next("provider_access.withdrawal");
            assert.deepEqual([provider, outcome], ["google", "withdrawn"]);
          }
          assert.deepEqual(seen.revoked.map(({ token, rowsLeft }) => `${token}:${rowsLeft}`).sort(), [`1//${subject}-second:0`, `1//${subject}:0`]);
        });
      }
    }

    await check("a sign-in with an attached provider account confirms the same address and removes nothing", async () => {
      const person = await makeUser(false);
      const subject = randomUUID();
      await link(person.id, "google", subject);
      seen.begin(subject);
      await ok(post("/sign-in/social", { provider: "google", idToken: { token: idToken("google", { email: person.email, email_verified: true }, subject) } }));
      assert.equal(await isVerified(person.id), true);
      assert.deepEqual(await linked(person.id), ["google"]);
      assert.deepEqual(seen.records, []);
    });

    await check(`${SWITCHED_OFF} is switched off`, async () => {
      const person = await makeUser(false);
      const bearer = await server.newSession(person.id);
      const answer = await post(SWITCHED_OFF, { newEmail: server.newAddress(), otp: "123456" }, bearer);
      assert.equal(answer.status, 400);
      assert.match(await answer.text(), /disabled/);
    });
  } finally {
    seen.stop();
    await cleanUp();
  }
  finish("proving routes");
}

void main().then(
  () => process.exit(0),
  (error) => {
    console.error(error);
    process.exit(1);
  },
);
