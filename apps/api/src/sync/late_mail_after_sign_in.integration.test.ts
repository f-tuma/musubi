import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { eq } from "drizzle-orm";
import { eventDeliveryActions } from "@musubi/calendar";
import { config, PROVIDER_WAIT_LIMIT_MS } from "@musubi/config";
import { account, claimEventOutbox, createCalendar, db, deleteExternalEvent, eventOutbox, events, externalCalendars, finishEventOutbox, getEventDeliveryStatus, getOwnProviderEventObservation, markOAuthAccountActive, requestEventDeliveryRetry, updateOAuthTokens, upsertExternalEvent, user, type EventOutboxRow } from "@musubi/db";
import { EventSchema } from "@musubi/types";
import { deliverEventOutbox } from "./event_delivery";
import { getAdapter } from "./engine";
import { observeProviderOrganizer, queueProviderOrganizer } from "./provider_organizer";

type Payload = EventOutboxRow["payload"];
const HOUR = 3_600_000, DAY = 24 * HOUR, SCOPE = "https://www.googleapis.com/auth/calendar.events";
const date = (at: number) => new Date(at).toISOString().slice(0, 10);

/** Google with one own calendar. `mails` lists the writes that notify guests. */
function fakeGoogle() {
  let version = 0;
  const state = { revoked: false, loseAnswer: false, held: undefined as Record<string, unknown> | undefined }, mails: string[] = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://fixture.test"); let body = ""; for await (const chunk of req) body += chunk;
    const json = (value: unknown, status = 200) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
    if (state.revoked) return json({ error: "invalid_grant" }, 400);
    if (url.pathname.endsWith("/token")) return json({ access_token: "refreshed", expires_in: 3600 });
    if (url.pathname.includes("/calendarList/")) return json({ id: "owner@example.test", primary: true, accessRole: "owner" });
    if (req.method === "GET") return state.held ? json(state.held) : json({}, 404);
    if (url.searchParams.get("sendUpdates") === "all") mails.push(req.method!);
    if (req.method === "DELETE") { state.held = undefined; res.writeHead(204); return void res.end(); }
    state.held = { status: "confirmed", organizer: { email: "owner@example.test", self: true }, iCalUID: "uid", ...state.held, ...JSON.parse(body), etag: `"v${++version}"` };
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
      return { owner, eventID, calendarID: calendar.id, change, row, deliver: () => deliverEventOutbox(id, getAdapter), state: async () => { const { status, errorCode } = await row(); return [status, errorCode]; },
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

    /** A meeting Google has, whose update was held: made `age` ago, access lost, signed in again. */
    const LATE = PROVIDER_WAIT_LIMIT_MS + 60_000;
    async function heldUpdate({ patch = { title: "Held", location: "Hall" } as object, edit = { patch } as object, age = LATE, signIn = true } = {}) {
      const f = await meeting(); await f.deliver(); assert.deepEqual(await f.state(), ["completed", null]); google.mails.length = 0;
      const request = async (edit: object) => {
        const [event] = await db.select().from(events).where(eq(events.id, f.eventID));
        return { operationID: randomUUID(), eventID: f.eventID, calendarID: f.calendarID, provider: "google", sendUpdates: "all", action: "update",
          expectedRevision: event!.revision, expectedStateVersion: (await getOwnProviderEventObservation(f.owner, f.eventID)).version, ...edit };
      };
      const send = async (edit: object) => { const asked = await request(edit); await queueProviderOrganizer(f.owner, asked); return asked.operationID; };
      const read = async (id: string) => (await db.select().from(eventOutbox).where(eq(eventOutbox.id, id)))[0]!;
      const set = (id: string, values: Partial<typeof eventOutbox.$inferInsert>) => db.update(eventOutbox).set(values).where(eq(eventOutbox.id, id));
      const deliver = async (id: string) => { await deliverEventOutbox(id, getAdapter); const { status, errorCode } = await read(id); return [status, errorCode]; };
      const hold = async (edit: object) => {
        const id = await send(edit); await set(id, { createdAt: new Date(Date.now() - age) }); await f.loseAccess();
        assert.deepEqual(await deliver(id), HELD); if (signIn) { await f.signIn(); await set(id, { nextAttemptAt: new Date() }); } return id;
      };
      /** A calendar pull that finds the meeting as Google has it now; nobody moved it there. */
      const pull = async (id: string) => {
        const item = google.state.held as { id: string; etag: string; summary: string; iCalUID: string }, { start, end, isAllDay, timeModel } = EventSchema.parse((await read(id)).payload.organizer!.sourceEvent);
        await upsertExternalEvent("google", f.owner, f.calendarID, "owner@example.test", item.id, { title: item.summary, color: "#112233", start, end, isAllDay, description: null, location: null, url: null, organizer: "owner@example.test", recurrence: null },
          item.etag, item.iCalUID, undefined, { timeModel: timeModel! });
      };
      return { ...f, request, send, read, set, deliver, hold, pull, id: await hold(edit) };
    }
    const content = () => { const { summary, description, location } = google.state.held!; return [summary, description, location]; };
    const stored = async (id: string) => { const [event] = await db.select().from(events).where(eq(events.id, id)); return [event!.title, event!.description, event!.location]; };
    const ENDED = ["not-needed", "sent-with-newer-edit"], PENDING = /Reconcile the previous operation first/;

    // The next edit takes the held one along: both fields, one mail, no Retry.
    {
      const f = await heldUpdate(); assert.deepEqual(await f.deliver(f.id), HELD, "a new sign-in alone does not send it");
      const observed = await observeProviderOrganizer(f.owner, f.eventID, await getOwnProviderEventObservation(f.owner, f.eventID));
      assert.equal(observed.organizerEdit?.expectedRevision, (await f.read(f.id)).revision, "the meeting can be edited");
      const patch = { title: "Newer", description: "Newer notes" }, asked = await f.request({ patch }), saved = await queueProviderOrganizer(f.owner, asked);
      assert.equal(saved.replayed, false); assert.equal((await queueProviderOrganizer(f.owner, asked)).replayed, true, "a repeated request is the same operation");
      await assert.rejects(queueProviderOrganizer(f.owner, { ...asked, patch: { ...patch, location: "Hall" } }), /different request/, "the carried field was not asked for");
      const held = await f.read(f.id); assert.deepEqual([held.status, held.errorCode], ENDED);
      assert.deepEqual(await f.deliver(asked.operationID), ["completed", null]); await f.deliver(f.id);
      assert.deepEqual([google.mails, content()], [["PATCH"], ["Newer", "Newer notes", "Hall"]]); assert.deepEqual(await stored(f.eventID), content());
    }
    // The newer edit was held as well: the third one takes the fields of all.
    {
      const f = await heldUpdate(), second = await f.hold({ patch: { description: "Second" } }), third = await f.send({ patch: { title: "Third" } });
      for (const id of [f.id, second]) { const row = await f.read(id); assert.deepEqual([row.status, row.errorCode], ENDED); }
      assert.deepEqual(await f.deliver(third), ["completed", null]);
      assert.deepEqual([google.mails, content()], [["PATCH"], ["Third", "Second", "Hall"]]); assert.deepEqual(await stored(f.eventID), content());
    }
    // A cancellation replaces it: guests get the cancellation only.
    {
      const f = await heldUpdate(), id = await f.send({ action: "delete" }); assert.deepEqual(await f.deliver(id), ["completed", null]);
      assert.deepEqual([google.mails, google.state.held, (await f.read(f.id)).status], [["DELETE"], undefined, "not-needed"]);
    }
    // An unchanged item read since then is the version the change was made against.
    {
      const f = await heldUpdate(), row = await f.read(f.id);
      await f.set(f.id, { remoteSnapshot: { externalEventId: row.externalEventID!, etag: row.expectedEtag, deleted: false, observedAt: new Date().toISOString() } });
      assert.deepEqual(await f.deliver(await f.send({ patch: { title: "Newer" } })), ["completed", null]); assert.deepEqual([google.mails, content()], [["PATCH"], ["Newer", "Notes", "Hall"]]);
    }

    // Retry sends a held change although the meeting was read again unchanged, before Retry, after it or both.
    const moved = timed(now + 8 * DAY, now + 8 * DAY + HOUR), retimed = { edit: { patch: { title: "Held", time: moved } } }, cancelled = { edit: { action: "delete" } };
    for (const [options, mail] of [[retimed, "PATCH"], [cancelled, "DELETE"]] as const) for (const [before, after] of [[true, false], [false, true], [true, true]]) {
      const f = await heldUpdate(options), row = await f.read(f.id), seen = async () => (await f.read(f.id)).remoteSnapshot?.etag;
      if (before) { await f.pull(f.id); assert.equal(await seen(), row.expectedEtag, "the pull kept the version the change was made against"); }
      await requestEventDeliveryRetry(f.owner, f.eventID, f.id); if (after) { await f.pull(f.id); assert.equal(await seen(), row.expectedEtag); }
      assert.deepEqual([mail, before, after, ...await f.deliver(f.id), ...google.mails], [mail, before, after, "completed", null, mail]);
      if (mail === "PATCH") assert.equal(content()[0], "Held"); else assert.equal(google.state.held, undefined);
    }

    // Changed or deleted at Google since: Retry ends as a conflict the person sees, nothing is overwritten and nobody is mailed.
    for (const [options, gone] of [[retimed, false], [retimed, true], [cancelled, false]] as const) for (const pulled of [true, false]) {
      const f = await heldUpdate(options), item = google.state.held!;
      if (gone) google.state.held = undefined; else Object.assign(item, { summary: "Theirs", etag: '"theirs"' });
      if (pulled) { if (gone) await deleteExternalEvent("google", f.calendarID, String(item.id)); else await f.pull(f.id); assert.equal((await f.read(f.id)).status, "blocked"); assert.ok((await f.read(f.id)).remoteSnapshot); }
      await requestEventDeliveryRetry(f.owner, f.eventID, f.id);
      assert.deepEqual([gone, pulled, ...await f.deliver(f.id), ...google.mails], [gone, pulled, "conflict", "provider-conflict"]); assert.equal((await f.target()).status, "conflict");
      if (gone) assert.equal(google.state.held, undefined); else assert.equal(content()[0], "Theirs");
      await assert.rejects(requestEventDeliveryRetry(f.owner, f.eventID, f.id), { code: "delivery-conflict-unresolved" });
    }
    // A change that is not late goes out by itself after the sign-in, read again unchanged or not; one that Google changed waits.
    for (const changed of [false, true]) {
      const f = await heldUpdate({ ...retimed, age: 0, signIn: false }); if (changed) Object.assign(google.state.held!, { summary: "Theirs", etag: '"theirs"' });
      await f.pull(f.id); await f.signIn(); assert.equal((await f.read(f.id)).status, changed ? "blocked" : "retry"); if (changed) continue;
      await f.set(f.id, { nextAttemptAt: new Date() }); assert.deepEqual([...await f.deliver(f.id), ...google.mails], ["completed", null, "PATCH"]);
    }

    // Everything else keeps the rule it had: the newer edit is refused and nothing changes.
    const snapshot = (etag: string, deleted = false) => ({ remoteSnapshot: { externalEventId: "item", etag, deleted, observedAt: new Date().toISOString() } });
    const cases: [string, Parameters<typeof heldUpdate>[0], (row: EventOutboxRow) => Partial<typeof eventOutbox.$inferInsert>][] = [
      ["event over", { patch: { time: timed(now - 2 * HOUR, now - HOUR) } }, row => ({ status: row.status })],
      ["not late", {}, () => ({ createdAt: new Date() })],
      ["another reason", {}, () => ({ errorCode: "provider-write-unsupported" })],
      ["queued again", {}, () => ({ status: "retry" })],
      ["may have been written", {}, () => ({ uncertain: true })],
      ["dispatched", {}, row => ({ payload: { ...row.payload, organizer: { ...row.payload.organizer!, dispatch: { kind: "google-organizer-dispatch", version: 1, startedAt: new Date().toISOString() } } } })],
      ["unreadable dispatch", {}, row => ({ payload: { ...row.payload, organizer: { ...row.payload.organizer!, dispatch: {} } } as unknown as Payload })],
      ["changed at Google", {}, () => snapshot('"other"')],
      ["deleted at Google", {}, row => snapshot(row.expectedEtag!, true)],
      ["another version", {}, () => ({ expectedEtag: '"other"' })],
      ["another revision", {}, row => ({ revision: row.revision - 1 })],
    ];
    for (const [name, options, values] of cases) {
      const f = await heldUpdate(options); await f.set(f.id, values(await f.read(f.id))); const before = [await f.read(f.id), await stored(f.eventID)];
      await assert.rejects(f.send({ patch: { title: "Newer" } }), PENDING, name);
      assert.deepEqual([await f.read(f.id), await stored(f.eventID), google.mails], [...before, []], name);
    }
    // One more unfinished change of the meeting refuses it too, whichever of the two is read first.
    for (const other of ["00000000-0000-4000-8000-000000000000", "ffffffff-ffff-4fff-bfff-ffffffffffff"]) {
      const f = await heldUpdate(), row = await f.read(f.id);
      await db.insert(eventOutbox).values({ ...row, id: other, mutationID: other, position: 1, predecessorID: null, status: "retry" });
      await assert.rejects(f.send({ patch: { title: "Newer" } }), PENDING); assert.deepEqual([(await f.read(f.id)).status, google.mails], ["blocked", []]);
    }
    // Without a sign-in there is nothing to send with.
    {
      const f = await heldUpdate({ signIn: false }), before = await stored(f.eventID); await assert.rejects(f.send({ patch: { title: "Newer" } }));
      assert.deepEqual([(await f.read(f.id)).status, await stored(f.eventID), google.mails], ["blocked", before, []]);
    }
    // An item changed at Google meanwhile is not overwritten.
    {
      const f = await heldUpdate(); Object.assign(google.state.held!, { summary: "Theirs", etag: '"theirs"' });
      await assert.rejects(f.send({ patch: { description: "Newer" } }), /provider meeting changed/i);
      assert.deepEqual([(await f.read(f.id)).status, google.mails, content()[0]], ["blocked", [], "Theirs"]);
    }
  } finally {
    globalThis.fetch = realFetch; config.api.providerOrganizerEditsEnabled = oldFlag;
    for (const owner of owners) await db.delete(user).where(eq(user.id, owner));
    await new Promise<void>(resolve => { google.server.close(() => resolve()); google.server.closeAllConnections(); }); await db.$client.end();
  }
  console.log("Late mail to guests waits for the person after a new sign-in: OK");
}

main().catch(error => { console.error(error); process.exitCode = 1; });
