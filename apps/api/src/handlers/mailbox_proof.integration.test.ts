import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { eq, inArray, sql } from "drizzle-orm";
import { checks, REFUSAL, setUp } from "./social_account.fixture";

// Until somebody proves that they hold an account's mailbox, whoever created the
// account may be a stranger. The proof must leave that stranger no way in, and
// must not cost an account that was already proved, or anybody else, a thing.

const OLD_PASSWORD = "password-before-proof";
const NEW_PASSWORD = "password-after-proof";

async function main() {
  const server = await setUp();
  const { newAddress, makeUser, findUser, idToken, send, post, linked, sessions, newSession, sessionCookie, cleanUp, mails, mailTo, linkIn, db, tables: t } = server;
  const { check, finish } = checks();

  async function ok(response: Response | Promise<Response>) {
    const answer = await response;
    assert.ok(answer.status === 200 || answer.status === 302, `${answer.status} ${await answer.clone().text()}`);
    assert.ok(!answer.headers.get("location")?.includes("error="), answer.headers.get("location") ?? "");
    return answer;
  }
  async function codeFor(email: string, type: string) {
    await ok(post("/email-otp/send-verification-otp", { email, type }));
    return /^(\d{6}) is your/.exec(mailTo(email, /is your Musubi code/).subject)![1];
  }
  const signIn = (email: string, password: string) => post("/sign-in/email", { email, password });
  async function sessionUser(bearer: string) {
    const body = await (await send("/api/auth/get-session", { bearer })).json() as { user: { id: string } } | null;
    return body?.user.id;
  }
  async function askConfirmation(email: string) {
    await ok(post("/send-verification-email", { email }));
    return linkIn(mailTo(email, /Confirm your email/).html, "/verify-email");
  }
  const open = (link: URL, cookies?: Map<string, string>) => send(link.pathname + link.search, { cookies });

  const proofs: { name: string; resets: boolean; prove: (email: string) => Promise<unknown> }[] = [
    { name: "confirmation link", resets: false, prove: async (email) => ok(open(await askConfirmation(email))) },
    { name: "confirmation code", resets: false, prove: async (email) =>
      ok(post("/email-otp/verify-email", { email, otp: await codeFor(email, "email-verification") })) },
    { name: "password reset link", resets: true, prove: async (email) => {
      await ok(post("/request-password-reset", { email }));
      const token = linkIn(mailTo(email, /Reset your password/).html, "/reset-password").searchParams.get("token");
      return ok(post("/reset-password", { token, newPassword: NEW_PASSWORD }));
    } },
    { name: "password reset code", resets: true, prove: async (email) =>
      ok(post("/email-otp/reset-password", { email, otp: await codeFor(email, "forget-password"), password: NEW_PASSWORD })) },
  ];
  const codeSignIn = { name: "sign-in code", resets: false, prove: async (email: string) =>
    ok(post("/sign-in/email-otp", { email, otp: await codeFor(email, "sign-in") })) };

  async function event(creatorID: string, calendarID: string, { linkedTo = [calendarID], ...values }: { linkedTo?: string[] } & Partial<typeof t.events.$inferInsert> = {}) {
    const id = randomUUID();
    const start = new Date("2030-01-01T10:00:00Z");
    await db.insert(t.events).values({ id, creatorID, title: id, color: "#000000", start, end: start, organizer: "", originCalendarID: calendarID, ...values });
    await db.insert(t.calendarEvents).values(linkedTo.map((linked) => ({ eventID: id, calendarID: linked })));
    return id;
  }
  /** Series whose master lives only in a mirror, as an import stores them, with changed occurrences linked elsewhere. */
  async function linkedSeries(userID: string, { own, mirrors: [mirror, otherMirror] }: { own: string; mirrors: string[] }) {
    let day = 1;
    const master = () => event(userID, mirror, { recurrence: "RRULE:FREQ=DAILY;COUNT=9" });
    const occurrence = (seriesID: string, home: string, linkedTo: string[]) => event(userID, home, {
      linkedTo, seriesID, originalStart: { kind: "instant", value: `2030-01-0${++day}T10:00:00.000Z` },
    });
    const [first, second, homedElsewhere, acrossMirrors] = [await master(), await master(), await master(), await master()];
    return {
      own, mirrored: [first, second], homedElsewhere,
      single: await event(userID, mirror, { linkedTo: [mirror, own] }),
      linked: [await occurrence(first, mirror, [mirror, own]), await occurrence(first, mirror, [mirror, own]), await occurrence(second, mirror, [mirror, own])],
      ownOccurrence: await occurrence(homedElsewhere, own, [own]),
      unlinked: [await occurrence(first, mirror, [mirror]), await occurrence(acrossMirrors, mirror, [mirror, otherMirror])],
      masters: [first, second, homedElsewhere, acrossMirrors],
    };
  }
  type Series = Awaited<ReturnType<typeof linkedSeries>>;
  const rowsOf = async (ids: string[]) => new Map((await db.select().from(t.events).where(inArray(t.events.id, ids))).map((row) => [row.id, row]));
  /** After the mirrors are gone: every linked occurrence keeps its row, series and link, and lives or ends as a single linked event does. */
  async function assertSeriesRemoved(series: Series, before: Map<string, typeof t.events.$inferSelect>) {
    const after = await rowsOf([...before.keys()]);
    const calendarsOf = (id: string) => t.getEventCalendars(id);
    assert.deepEqual(after.get(series.ownOccurrence), before.get(series.ownOccurrence), "an occurrence of another home changed");
    for (const id of [series.single, ...series.linked]) {
      const { deletedAt, originCalendarID, seriesID, originalStart } = after.get(id)!;
      assert.deepEqual([!!deletedAt, originCalendarID, seriesID, originalStart], [true, null, before.get(id)!.seriesID, before.get(id)!.originalStart]);
      assert.deepEqual(await calendarsOf(id), [series.own]);
    }
    for (const id of [...series.mirrored, series.homedElsewhere]) {
      assert.ok(after.get(id)?.deletedAt, "a referenced master is not a tombstone");
      assert.deepEqual(await calendarsOf(id), []);
    }
    for (const id of series.unlinked) assert.equal(after.get(id), undefined, "an occurrence without a calendar stayed");
  }
  const asMember = { isExternal: true, email: sql`${t.user.id} || '@federated.invalid'` };
  /** Gives an account one of everything a person can connect, share or join. */
  async function furnish(userID: string) {
    const other = await makeUser();
    const visitor = await makeUser(false);
    const regular = await makeUser(false);
    await db.update(t.user).set({ ...asMember, homeServer: "https://elsewhere.example.test" }).where(inArray(t.user.id, [visitor.id, regular.id]));
    const own = await t.createCalendar({ creatorID: userID, name: "Own", color: "#000000" });
    const foreign = await t.createCalendar({ creatorID: other.id, name: "Foreign", color: "#000000" });
    await db.insert(t.calendarMembers).values([
      ...[other, visitor, regular].map((member) => ({ userID: member.id, calendarID: own.id, role: "editor" })),
      { userID, calendarID: foreign.id, role: "editor" },
      { userID: regular.id, calendarID: foreign.id, role: "viewer" },
    ]);
    await db.insert(t.memberTokens).values([visitor, regular].map((member) => ({ userID: member.id, tokenHash: randomUUID() })));
    const [ownEvent, foreignEvent] = [await event(userID, own.id), await event(other.id, foreign.id)];
    await db.insert(t.calendarInvites).values([
      { calendarID: own.id, createdBy: other.id }, { calendarID: foreign.id, createdBy: userID },
      { calendarID: foreign.id, createdBy: other.id }, { calendarID: foreign.id },
    ]);
    // An event has at most one live share; the other member's own event keeps theirs.
    const othersEvent = await event(other.id, foreign.id);
    await db.insert(t.eventShares).values([[ownEvent, other.id], [foreignEvent, userID], [othersEvent, other.id]]
      .map(([eventID, createdBy]) => ({ eventID, createdBy, token: randomUUID(), mode: "view" })));

    const microsoftSubject = randomUUID();
    await db.insert(t.account).values([["microsoft", microsoftSubject], ["google", randomUUID()]]
      .map(([providerId, accountId]) => ({ id: randomUUID(), userId: userID, providerId, accountId, refreshToken: "refresh" })));
    await db.insert(t.caldavAccounts).values({ userID, serverUrl: "https://dav.example.test", username: "u", encryptedPassword: "x" });
    const mirrors: string[] = [];
    for (const provider of ["google", "microsoft", "caldav"]) {
      const mirror = await t.createCalendar({ creatorID: userID, name: provider, color: "#000000" });
      mirrors.push(mirror.id);
      await event(userID, mirror.id);
      const source = { provider, userID, accountID: `${provider}-${userID}` };
      await db.insert(t.externalCalendars).values([
        { ...source, calendarID: mirror.id, externalCalendarID: "shown" },
        { ...source, calendarID: null, externalCalendarID: "hidden", disabled: true },
      ]);
    }
    await db.insert(t.musubiAccounts).values({ userID, server: "https://elsewhere.example.test", remoteUserID: "r", encryptedToken: "x" });
    await db.insert(t.pushSubscriptions).values({ userID, endpoint: `https://push.example.test/${randomUUID()}`, p256dh: "x", auth: "x" });
    return { own: own.id, foreign: foreign.id, ownEvent, foreignEvent, othersEvent, mirrors, other: other.id, visitor: visitor.id, regular: regular.id, microsoftSubject };
  }
  type Furnished = Awaited<ReturnType<typeof furnish>>;
  async function state(userID: string, f: Furnished) {
    const members = async (calendarID: string) => (await db.select().from(t.calendarMembers).where(eq(t.calendarMembers.calendarID, calendarID)))
      .map((row) => row.userID).sort();
    return {
      providers: (await linked(userID)).filter((provider) => provider !== "credential").sort(),
      sources: await db.$count(t.externalCalendars, eq(t.externalCalendars.userID, userID)),
      mirrors: await db.$count(t.calendars, inArray(t.calendars.id, f.mirrors)),
      mirroredEvents: await db.$count(t.calendarEvents, inArray(t.calendarEvents.calendarID, f.mirrors)),
      caldav: await db.$count(t.caldavAccounts, eq(t.caldavAccounts.userID, userID)),
      servers: await db.$count(t.musubiAccounts, eq(t.musubiAccounts.userID, userID)),
      devices: await db.$count(t.pushSubscriptions, eq(t.pushSubscriptions.userID, userID)),
      ownInvites: await db.$count(t.calendarInvites, eq(t.calendarInvites.calendarID, f.own)),
      foreignInvites: await db.$count(t.calendarInvites, eq(t.calendarInvites.calendarID, f.foreign)),
      ownMembers: await members(f.own),
      foreignMembers: await members(f.foreign),
      ownShares: await db.$count(t.eventShares, inArray(t.eventShares.eventID, [f.ownEvent, f.foreignEvent])),
      othersShares: await db.$count(t.eventShares, eq(t.eventShares.eventID, f.othersEvent)),
      visitorTokens: await db.$count(t.memberTokens, eq(t.memberTokens.userID, f.visitor)),
      regularTokens: await db.$count(t.memberTokens, eq(t.memberTokens.userID, f.regular)),
      ownEvent: await db.$count(t.calendarEvents, eq(t.calendarEvents.eventID, f.ownEvent)),
    };
  }
  const untouched = (userID: string, f: Furnished): Awaited<ReturnType<typeof state>> => ({
    providers: ["google", "microsoft"], sources: 6, mirrors: 3, mirroredEvents: 3, caldav: 1, servers: 1, devices: 1,
    ownInvites: 1, foreignInvites: 3,
    ownMembers: [userID, f.other, f.visitor, f.regular].sort(), foreignMembers: [userID, f.other, f.regular].sort(),
    ownShares: 2, othersShares: 1,
    visitorTokens: 1, regularTokens: 1, ownEvent: 1,
  });
  const cleaned = (userID: string, f: Furnished): Awaited<ReturnType<typeof state>> => ({
    ...untouched(userID, f),
    providers: [], sources: 0, mirrors: 0, mirroredEvents: 0, caldav: 0, servers: 0, devices: 0,
    ownInvites: 0, foreignInvites: 2, ownMembers: [userID], ownShares: 0, visitorTokens: 0,
  });
  /** The most parameters that one statement takes while an account with `size` of everything is proved. */
  async function largestStatement(size: number) {
    const { id } = await makeUser(false);
    const furnished = await furnish(id);
    const { own, mirrors: [mirror] } = furnished;
    const many = <T>(make: (id: string) => T) => Array.from({ length: size }, () => make(randomUUID()));
    const start = new Date("2030-01-01T10:00:00Z");
    const row = { creatorID: id, title: "One of many", color: "#000000", start, end: start, organizer: "" };
    const masters = many((master) => ({ ...row, id: master, originCalendarID: mirror }));
    const single = many((only) => ({ ...row, id: only, originCalendarID: mirror }));
    const occurrences = masters.map((master) => ({
      ...row, id: randomUUID(), originCalendarID: own, seriesID: master.id, originalStart: { kind: "instant" as const, value: start.toISOString() },
    }));
    await db.insert(t.events).values([...masters, ...single]);
    await db.insert(t.events).values(occurrences);
    await db.insert(t.calendarEvents).values([
      ...[...masters, ...single].map((event) => ({ eventID: event.id, calendarID: mirror })),
      ...occurrences.map((event) => ({ eventID: event.id, calendarID: own })),
    ]);
    const tasks = many((task) => ({ id: task, creatorID: id, title: "One of many", originCalendarID: mirror }));
    await db.insert(t.tasks).values(tasks);
    await db.insert(t.calendarTasks).values(tasks.flatMap((task) => [mirror, own].map((calendarID) => ({ taskID: task.id, calendarID }))));
    const calendars = many((calendar) => ({ id: calendar, creatorID: id, name: "One of many", color: "#000000" }));
    await db.insert(t.calendars).values(calendars);
    await db.insert(t.externalCalendars).values(calendars.map((calendar) => (
      { provider: "google", userID: id, accountID: `google-${id}`, calendarID: calendar.id, externalCalendarID: calendar.id })));
    const members = await Promise.all(many(() => makeUser(false)));
    await db.insert(t.calendarMembers).values(members.map((member) => ({ userID: member.id, calendarID: own, role: "viewer" })));

    const { prototype } = createRequire(new URL("../../../../packages/db/package.json", import.meta.url))("pg").Client;
    const { query } = prototype;
    let largest = 0;
    prototype.query = function (...args: [unknown, unknown]) {
      if (Array.isArray(args[1])) largest = Math.max(largest, args[1].length);
      return query.apply(this, args);
    };
    try {
      assert.equal((await t.proveUserAddress(id, 60)).proved, true);
    } finally {
      prototype.query = query;
    }
    assert.deepEqual(await state(id, furnished), cleaned(id, furnished));
    assert.equal(await db.$count(t.events, inArray(t.events.id, single.map((event) => event.id))), 0);
    return largest;
  }
  /** Signs up with a password, as anybody can under an address that is not theirs. */
  async function signUp() {
    const email = newAddress();
    const cookies = new Map<string, string>();
    const response = await ok(send("/api/auth/sign-up/email", { body: { email, password: OLD_PASSWORD, name: "Somebody" }, cookies }));
    const { token } = await response.json() as { token: string | null };
    const { id } = (await findUser(email))!;
    // A server that requires confirmation mails a link now and gives no session;
    // an unconfirmed account can still have one from before that was required.
    mails.length = 0;
    return { id, email, token: token ?? await newSession(id), cookies };
  }
  const setVerified = (id: string) => db.update(t.user).set({ emailVerified: true }).where(eq(t.user.id, id));
  const isVerified = async (id: string) => (await db.select().from(t.user).where(eq(t.user.id, id)))[0].emailVerified;

  try {
    for (const { name, resets, prove } of [...proofs, codeSignIn]) {
      await check(`${name}: takes everything an unproven account collected`, async () => {
        const { id, email, token } = await signUp();
        const furnished = await furnish(id);
        const bystander = await makeUser(false);
        const theirs = await furnish(bystander.id);
        // Contact data keeps the letter case a member's server sent.
        const claims = { [furnished.visitor]: email.toUpperCase(), [furnished.regular]: newAddress() };
        for (const [member, contactEmail] of Object.entries(claims)) await db.update(t.user).set({ contactEmail }).where(eq(t.user.id, member));
        const contacts = async () => Object.fromEntries((await db.select().from(t.user).where(inArray(t.user.id, Object.keys(claims))))
          .map((row) => [row.id, row.contactEmail]));
        await newSession(bystander.id);
        assert.deepEqual(await state(id, furnished), untouched(id, furnished));

        await prove(email);
        assert.deepEqual(await state(id, furnished), cleaned(id, furnished));
        assert.equal(await isVerified(id), true);
        assert.deepEqual(await contacts(), { ...claims, [furnished.visitor]: null }, "a member still has the proved address as contact data");
        assert.equal(await sessionUser(token), undefined, "an earlier session is still valid");
        const again = await post("/sign-in/social", { provider: "microsoft", idToken: { token: idToken("microsoft", { email }, furnished.microsoftSubject) } });
        assert.deepEqual([again.status, await again.json()], REFUSAL);
        // Better Auth drops the password at a sign-in by code; a confirmation keeps it.
        const keepsPassword = !resets && name !== codeSignIn.name;
        assert.equal((await signIn(email, OLD_PASSWORD)).status, keepsPassword ? 200 : 401);
        if (resets) assert.equal((await signIn(email, NEW_PASSWORD)).status, 200);

        assert.deepEqual(await state(bystander.id, theirs), untouched(bystander.id, theirs));
        assert.equal(await sessions(bystander.id), 1);
      });
      await check(`${name}: costs a proven account ${resets ? "only the device without a session" : "no connection"}`, async () => {
        const { id, email, token } = await signUp();
        const furnished = await furnish(id);
        await setVerified(id);
        // A proven address needs no confirmation: nothing is mailed for it.
        if (name === "confirmation link") return assert.rejects(prove(email), /no mail for/);
        await prove(email);
        // The furnished device names no session; a reset keeps none like that.
        assert.deepEqual(await state(id, furnished), { ...untouched(id, furnished), devices: resets ? 0 : 1 });
        assert.equal(await sessionUser(token), resets ? undefined : id);
        assert.equal((await signIn(email, resets ? NEW_PASSWORD : OLD_PASSWORD)).status, 200);
      });
    }
    for (const { name, prove } of [...proofs, codeSignIn]) {
      await check(`${name}: takes a mirror whose series have occurrences linked elsewhere`, async () => {
        const { id, email, token } = await signUp();
        const furnished = await furnish(id);
        const series = await linkedSeries(id, furnished);
        const before = await rowsOf([...series.masters, ...series.linked, ...series.unlinked, series.single, series.ownOccurrence]);
        await prove(email);
        assert.deepEqual(await state(id, furnished), cleaned(id, furnished));
        assert.deepEqual([await isVerified(id), await sessionUser(token)], [true, undefined]);
        await assertSeriesRemoved(series, before);
      });
    }
    await check("disconnecting takes such a mirror, and the purge waits for the occurrences", async () => {
      const { id } = await makeUser();
      const furnished = await furnish(id);
      const series = await linkedSeries(id, furnished);
      const before = await rowsOf([...series.masters, ...series.linked, ...series.unlinked, series.single, series.ownOccurrence]);
      for (const provider of ["google", "microsoft"]) await t.removeExternalAccountData(provider, id, `${provider}-${id}`);
      await assertSeriesRemoved(series, before);

      const expire = (ids: string[]) => db.update(t.events).set({ deletedAt: new Date("2020-01-01") }).where(inArray(t.events.id, ids));
      const remaining = async () => [...(await rowsOf([...before.keys()])).keys()].sort();
      await expire(series.masters);
      await t.purgeDeletedEvents(new Date("2021-01-01"));
      assert.deepEqual(await remaining(), [...series.mirrored, series.homedElsewhere, ...series.linked, series.single, series.ownOccurrence].sort());
      await expire(series.linked);
      await t.purgeDeletedEvents(new Date("2021-01-01"));
      assert.deepEqual(await remaining(), [series.homedElsewhere, series.single, series.ownOccurrence].sort());
    });
    await check("a proof takes a calendar of any size: no statement grows with what the account holds", async () => {
      const few = await largestStatement(1);
      assert.ok(few > 0, "no statement was seen");
      assert.equal(await largestStatement(100), few);
    });
    await check("a second proof, by a reset, takes only the device without a session", async () => {
      const { id, email } = await signUp();
      await proofs[0].prove(email);
      const furnished = await furnish(id);
      await proofs[2].prove(email);
      assert.deepEqual(await state(id, furnished), { ...untouched(id, furnished), devices: 0 });
    });
    await check("a member from another server is not changed", async () => {
      const visitor = await makeUser(false);
      await db.update(t.user).set(asMember).where(eq(t.user.id, visitor.id));
      await db.insert(t.memberTokens).values({ userID: visitor.id, tokenHash: randomUUID() });
      assert.equal((await t.proveUserAddress(visitor.id, 60)).proved, false);
      assert.equal(await db.$count(t.memberTokens, eq(t.memberTokens.userID, visitor.id)), 1);
    });

    await check("confirming in the browser that signed up leaves it signed in", async () => {
      const { id, email, cookies } = await signUp();
      await ok(open(await askConfirmation(email), cookies));
      const body = await (await send("/api/auth/get-session", { cookies })).json() as { user: { id: string; emailVerified: boolean } } | null;
      assert.deepEqual([body?.user.id, body?.user.emailVerified, await sessions(id)], [id, true, 1]);
    });
    await check("confirming in another browser signs nobody in, and the browser that signed up only once", async () => {
      const { id, email, cookies } = await signUp();
      const link = await askConfirmation(email);
      const visitor = await makeUser();
      for (const signedInAs of [null, visitor.id]) {
        const other = await signUp();
        const browser = new Map(signedInAs ? [await sessionCookie(await newSession(signedInAs))] : []);
        await ok(open(await askConfirmation(other.email), browser));
        const body = await (await send("/api/auth/get-session", { cookies: browser })).json() as { user: { id: string } } | null;
        assert.deepEqual([await isVerified(other.id), await sessions(other.id), body?.user.id ?? null], [true, 0, signedInAs]);
      }
      await ok(open(link, cookies));
      const again = new Map([...cookies].filter(([name]) => !name.includes("session")));
      await ok(open(link, again));
      assert.deepEqual([await sessions(id), again.size], [1, 0]);
    });
    await check("a browser that signed up and is signed in to another account keeps that one", async () => {
      const { id, email, cookies } = await signUp();
      const visitor = await makeUser();
      const [name, value] = await sessionCookie(await newSession(visitor.id));
      cookies.set(name, value);
      await ok(open(await askConfirmation(email), cookies));
      const body = await (await send("/api/auth/get-session", { cookies })).json() as { user: { id: string } } | null;
      assert.deepEqual([await isVerified(id), await sessions(id), body?.user.id], [true, 0, visitor.id]);
    });
    await check("a second sign-up with the address is not signed in by the link of the first", async () => {
      const { id, email } = await signUp();
      const cookies = new Map<string, string>();
      await send("/api/auth/sign-up/email", { body: { email, password: NEW_PASSWORD, name: "Somebody else" }, cookies });
      await ok(open(await askConfirmation(email), cookies));
      assert.deepEqual([await isVerified(id), await sessions(id)], [true, 0]);
    });
    const requestChange = async (bearer: string, newEmail: string) => ok(post("/change-email", { newEmail }, bearer));
    for (const { name, prove } of [...proofs, codeSignIn]) {
      await check(`${name}: a change of address requested before it no longer applies`, async () => {
        const { id, email, token } = await signUp();
        const elsewhere = newAddress();
        await requestChange(token, elsewhere);
        const link = linkIn(mailTo(elsewhere, /Confirm your email/).html, "/verify-email");
        await prove(email);
        const refused = await open(link);
        assert.equal(refused.status, 302);
        assert.equal(refused.headers.get("location"), "http://localhost:7531/email-verified?error=INVALID_TOKEN");
        link.searchParams.delete("callbackURL");
        assert.equal((await open(link)).status, 401);
        assert.equal((await findUser(email))?.id, id);
        assert.equal(await findUser(elsewhere), undefined);
      });
    }
    await check("an unproven account can change its address, and the new one is then proved", async () => {
      const { id, token } = await signUp();
      const next = newAddress();
      await requestChange(token, next);
      await ok(open(linkIn(mailTo(next, /Confirm your email/).html, "/verify-email")));
      assert.equal((await findUser(next))?.id, id);
      assert.equal(await isVerified(id), false);
      await proofs[0].prove(next);
      assert.equal(await isVerified(id), true);
    });
    await check("a proven account can change its address and keeps its connections", async () => {
      const { id, email } = await signUp();
      await proofs[0].prove(email);
      // A change asked for within a minute of the proof is refused.
      await db.update(t.verification).set({ value: new Date(Date.now() - 62_000).toISOString() }).where(eq(t.verification.identifier, `address-proof:${id}`));
      const furnished = await furnish(id);
      const next = newAddress();
      await requestChange(await newSession(id), next);
      await ok(open(linkIn(mailTo(email, /Approve your new email/).html, "/verify-email")));
      await ok(open(linkIn(mailTo(next, /Confirm your email/).html, "/verify-email")));
      assert.equal((await findUser(next))?.id, id);
      assert.equal(await isVerified(id), true);
      assert.deepEqual(await state(id, furnished), untouched(id, furnished));
    });
  } finally {
    await cleanUp();
  }
  finish("mailbox proof");
}

main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
