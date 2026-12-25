import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { eq } from "drizzle-orm";
import { eventDeliveryActions } from "@musubi/calendar";
import { config, PROVIDER_WAIT_LIMIT_MS } from "@musubi/config";
import { account, claimEventOutbox, createCalendar, db, eventOutbox, externalCalendars, finishEventOutbox, getEventDeliveryStatus, markOAuthAccountActive, requestEventDeliveryRetry, updateOAuthTokens, user, type EventOutboxRow } from "@musubi/db";
import { deliverEventOutbox } from "./event_delivery";
import { getAdapter } from "./engine";
import { queueProviderOrganizer } from "./provider_organizer";

type Payload = EventOutboxRow["payload"];
const HOUR = 3_600_000, DAY = 24 * HOUR, SCOPE = "https://www.googleapis.com/auth/calendar.events";
const date = (at: number) => new Date(at).toISOString().slice(0, 10);

/** Google with one own calendar. `mails` lists the writes that notify guests. */
function fakeGoogle() {
  const state = { revoked: false, loseAnswer: false, held: undefined as Record<string, unknown> | undefined }, mails: string[] = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://fixture.test"); let body = ""; for await (const chunk of req) body += chunk;
    const json = (value: unknown, status = 200) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
    if (state.revoked) return json({ error: "invalid_grant" }, 400);
    if (url.pathname.endsWith("/token")) return json({ access_token: "refreshed", expires_in: 3600 });
    if (url.pathname.includes("/calendarList/")) return json({ id: "owner@example.test", primary: true, accessRole: "owner" });
    if (req.method === "GET") return state.held ? json(state.held) : json({}, 404);
    if (url.searchParams.get("sendUpdates") === "all") mails.push(req.method!);
    state.held = { status: "confirmed", organizer: { email: "owner@example.test", self: true }, iCalUID: "uid", ...JSON.parse(body), etag: '"v1"' };
    return state.loseAnswer ? void req.socket.destroy() : json(state.held);
  });
  return { state, mails, server };
}

async function main() {
  assert.equal(process.env.ENVIRONMENT, "test", "Use a disposable test database");
  const google = fakeGoogle(), realFetch = globalThis.fetch, oldFlag = config.api.providerOrganizerEditsEnabled, owners: string[] = [];
  await new Promise<void>(resolve => google.server.listen(0, "127.0.0.1", resolve));
  const { port } = google.server.address() as { port: number };
  globalThis.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    assert.ok(["https://www.googleapis.com", "https://oauth2.googleapis.com"].includes(url.origin), `Unexpected request to ${url.origin}`);
    return realFetch(`http://127.0.0.1:${port}${url.pathname}${url.search}`, init);
  };
  config.api.providerOrganizerEditsEnabled = true;
  try {
    const now = Date.now(), at = (ms: number) => new Date(ms).toISOString().slice(0, 23);
    const timed = (start: number, end: number) => ({ kind: "zoned", timeZone: "Etc/UTC", startLocal: at(start), endLocal: at(end) });
    const allDay = (day: number) => ({ kind: "all-day", startDate: date(day), endDate: date(day) });
    const upcoming = timed(now + 7 * DAY, now + 7 * DAY + HOUR);

    /** A new meeting with a guest whose request waits; `age` is how long ago it was made. */
    async function meeting({ time = upcoming as object, age = 0 } = {}) {
      Object.assign(google.state, { revoked: false, loseAnswer: false, held: undefined }); google.mails.length = 0;
      const owner = `late-mail-${randomUUID()}`, id = randomUUID(), eventID = randomUUID(), accountID = randomUUID(); owners.push(owner);
      const tokens = () => ({ accessToken: "access", refreshToken: "refresh", accessTokenExpiresAt: new Date(Date.now() + HOUR) });
      await db.insert(user).values({ id: owner, name: "Owner", email: `${owner}@example.test` });
      await db.insert(account).values({ id: randomUUID(), userId: owner, providerId: "google", accountId: accountID, scope: SCOPE, ...tokens() });
      const calendar = await createCalendar({ creatorID: owner, name: "Meetings", color: "#112233" });
      await db.insert(externalCalendars).values({ provider: "google", userID: owner, accountID, calendarID: calendar.id, externalCalendarID: "owner@example.test" });
      await queueProviderOrganizer(owner, { operationID: id, eventID, calendarID: calendar.id, provider: "google", sendUpdates: "all", action: "create", time,
        content: { title: "Meeting", description: "Notes", location: "Room" }, guests: [{ email: "guest@example.test", optional: false }], color: "#112233" });
      const change = (values: Partial<typeof eventOutbox.$inferInsert>) => db.update(eventOutbox).set(values).where(eq(eventOutbox.id, id));
      await change({ createdAt: new Date(Date.now() - age) });
      const row = async () => (await db.select().from(eventOutbox).where(eq(eventOutbox.id, id)))[0]!;
      return { change, row, deliver: () => deliverEventOutbox(id, getAdapter), state: async () => { const { status, errorCode } = await row(); return [status, errorCode]; },
        loseAccess: async () => { google.state.revoked = true; await updateOAuthTokens(owner, "google", accountID, { ...tokens(), accessTokenExpiresAt: new Date(0) }); },
        signIn: async () => { google.state.revoked = false; assert.ok(await updateOAuthTokens(owner, "google", accountID, { ...tokens(), scope: SCOPE })); await markOAuthAccountActive(owner, "google", accountID); },
        target: async () => (await getEventDeliveryStatus(owner, eventID)).targets[0]!, retry: () => requestEventDeliveryRetry(owner, eventID, id) };
    }
    const HELD = ["blocked", "provider-reconnect-required"];
    const stopped = async (options?: Parameters<typeof meeting>[0]) => {
      const f = await meeting(options); await f.loseAccess(); await f.deliver(); assert.deepEqual(await f.state(), HELD); assert.deepEqual(google.mails, []); return f;
    };

    for (const [name, options] of Object.entries({
      "fresh": {}, "almost at the limit": { age: PROVIDER_WAIT_LIMIT_MS - HOUR }, "still running": { time: timed(now - HOUR, now + HOUR) }, "all day today": { time: allDay(Date.now()) },
    })) {
      const f = await stopped(options); await f.signIn(); await f.deliver();
      assert.deepEqual([name, ...await f.state(), ...google.mails], [name, "completed", null, "POST"]);
    }
    for (const [name, options] of Object.entries({
      "older than the limit": { age: PROVIDER_WAIT_LIMIT_MS + 60_000 }, "over": { time: timed(now - 2 * HOUR, now - HOUR) }, "all day yesterday": { time: allDay(now - DAY) },
    })) {
      const f = await stopped(options); await f.signIn(); await f.deliver();
      assert.deepEqual([name, ...await f.state(), ...google.mails], [name, ...HELD], "late mail does not go out by itself");
      const target = await f.target(); assert.deepEqual([target.status, target.organizerPhase, eventDeliveryActions(target).retry], ["blocked", "queued", true], "the person sees it and can send it");
      // Retry keeps the wait of the refused attempt, which passes here.
      await f.retry(); await f.change({ nextAttemptAt: new Date() }); await f.deliver(); assert.deepEqual([name, ...await f.state(), ...google.mails], [name, "completed", null, "POST"], "Retry sends it once");
    }

    // A sign-in that lands before the refused attempt is stored holds it too.
    for (const [age, expected] of [[0, "retry"], [PROVIDER_WAIT_LIMIT_MS + 60_000, "blocked"]] as const) {
      const f = await meeting({ age }), { id, leaseToken } = (await claimEventOutbox((await f.row()).id))!; await f.signIn();
      await finishEventOutbox(id, leaseToken!, "blocked", "provider-reconnect-required", { uncertain: false }); assert.equal((await f.row()).status, expected);
    }

    // A request that may be out is only checked, however old it is.
    {
      const f = await meeting({ age: 2 * DAY }); google.state.loseAnswer = true; await f.deliver(); google.state.loseAnswer = false;
      assert.deepEqual(google.mails, ["POST"]); await f.change({ status: "blocked", errorCode: "provider-reconnect-required" });
      await f.signIn(); assert.equal((await f.row()).status, "unconfirmed"); await f.deliver();
      assert.deepEqual([(await f.row()).status, google.mails], ["completed", ["POST"]], "found at Google, not sent again");
    }

    // A series is over with its last occurrence.
    const start = now - 10 * DAY, series = async (recurrence: string, extra = {}) => {
      const f = await stopped(), { payload } = await f.row();
      await f.change({ payload: { ...payload, event: { ...payload.event, start: new Date(start), end: new Date(start + HOUR), timeModel: undefined, recurrence, ...extra } } });
      await f.signIn(); return (await f.row()).status;
    };
    assert.equal(await series("RRULE:FREQ=DAILY"), "retry"); assert.equal(await series("RRULE:FREQ=DAILY;COUNT=20"), "retry");
    assert.equal(await series("RRULE:FREQ=DAILY;COUNT=3"), "blocked"); assert.equal(await series("RRULE:FREQ=DAILY;COUNT=3", { start: "unreadable" }), "blocked", "an unreadable time counts as over");

    // The other changes that mail people, and the ones that do not, all older than the limit.
    const occurrence = (guests: number) => ({ graphOccurrenceContent: { baseline: { master: { providerState: { attendees: Array(guests).fill({}) } }, instances: [] } } });
    for (const [part, expected] of [[{ rsvp: {} }, "blocked"], [{ graphMeetingCancellation: {} }, "blocked"], [occurrence(1), "blocked"], [occurrence(0), "retry"], [{}, "retry"]] as const) {
      const f = await stopped(), { payload } = await f.row();
      await f.change({ createdAt: new Date(now - 2 * DAY), payload: { event: payload.event, ...part } as unknown as Payload });
      await f.signIn(); assert.deepEqual([part, (await f.row()).status], [part, expected]);
    }
  } finally {
    globalThis.fetch = realFetch; config.api.providerOrganizerEditsEnabled = oldFlag;
    for (const owner of owners) await db.delete(user).where(eq(user.id, owner));
    await new Promise<void>(resolve => { google.server.close(() => resolve()); google.server.closeAllConnections(); }); await db.$client.end();
  }
  console.log("Late mail to guests waits for the person after a new sign-in: OK");
}

main().catch(error => { console.error(error); process.exitCode = 1; });
