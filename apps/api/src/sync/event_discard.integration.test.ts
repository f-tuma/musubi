import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import express from "express";
import { and, eq } from "drizzle-orm";
import { config } from "@musubi/config";
import {
  account, calendarEvents, calendarMembers, db, eventOutbox, events, externalEvents,
  getOwnProviderEventObservation, importExternalCalendar, markOAuthAccountActive, replaceMemberToken, updateOAuthTokens, user,
} from "@musubi/db";
import { CLIENT_VERSION_HEADER, EventDeliverySchema, PRODUCT_VERSION, type EventDeliveryTarget } from "@musubi/types";
import { issueMemberToken } from "../federation_tokens";
import { handlerDiscardEventChange, handlerGetEventDelivery } from "../handlers/event_delivery";
import { handlerCreateEvent, handlerEventScope, handlerRemoveEvent, handlerUpdateEvent } from "../handlers/events";
import { middlewareErrorHandler } from "../middleware/error_handler";
import { requireAuth } from "../middleware/require_auth";
import { googleAdapter } from "./adapters/google";
import { getAdapter, syncProvider } from "./engine";
import { deliverEventOutbox } from "./event_delivery";
import { queueProviderOrganizer } from "./provider_organizer";

type Item = Record<string, any>;
/** The address of the primary calendar, which is the account's own. */
const HOME = "owner@example.test";
const HOUR = 3_600_000, DAY = 24 * HOUR;
const SCOPE = "https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/tasks";

/** Google with calendars of one account. `writes` lists what it was asked to change, `mails` which of it notifies guests. */
function fakeGoogle() {
  let version = 0;
  const calendars = new Map<string, Map<string, Item>>(), writes: string[] = [], mails: string[] = [];
  /** `refuse`: the status every write gets. `down`: event reads fail. `revoked`: the access is gone. `lost`: the account can no longer see any calendar, so everything about them is a 404. `missing`: how many next reads of an event are a 404. `entry`: what the calendar list says otherwise about a calendar. `meanwhile`: runs once, just before a write is judged. */
  const state = { refuse: 0, down: false, revoked: false, lost: false, missing: 0, entry: {} as Item, meanwhile: undefined as (() => void) | undefined, reading: undefined as (() => Promise<unknown>) | undefined };
  const tag = () => `"v${++version}"`;
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://fixture.test"); let body = ""; for await (const chunk of req) body += chunk;
    const json = (value: unknown, status = 200) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
    if (url.pathname.endsWith("/token")) return state.revoked ? json({ error: "invalid_grant" }, 400) : json({ access_token: "refreshed", expires_in: 3600 });
    if (state.revoked) return json({}, 401);
    if (url.pathname.endsWith("/users/@me/lists")) return json({ items: [] });
    if (state.lost) return json({ error: { code: 404, errors: [{ reason: "notFound" }] } }, 404);
    const listed = (id: string) => ({ id, summary: id, backgroundColor: "#112233", accessRole: "owner", primary: id === HOME, ...state.entry });
    if (url.pathname.endsWith("/calendarList")) return json({ items: [...calendars.keys()].map(listed) });
    if (url.pathname.includes("/calendarList/")) return json(listed(url.pathname.endsWith("/primary") ? HOME : decodeURIComponent(url.pathname.split("/").pop()!)));
    const [, calendar, id, instances] = /\/calendars\/([^/]+)\/events(?:\/([^/]+))?(\/instances)?$/.exec(url.pathname) ?? [];
    const items = calendars.get(decodeURIComponent(calendar ?? "")); if (!items) return json({ error: "Unexpected fixture route" }, 500);
    if (req.method === "GET") {
      await state.reading?.();
      if (state.down && id) return json({}, 503);
      if (!id) return json({ items: [...items.values()], nextSyncToken: "cursor" });
      if (instances) return json({ items: [...items.values()].filter(item => item.recurringEventId === id && Date.parse(item.originalStartTime.dateTime) === Date.parse(url.searchParams.get("originalStart")!)) });
      if (state.missing) { state.missing--; return json({}, 404); }
      return items.has(id) ? json(items.get(id)) : json({}, 404);
    }
    writes.push(req.method!); if (url.searchParams.get("sendUpdates") === "all") mails.push(req.method!);
    state.meanwhile?.(); state.meanwhile = undefined;
    if (state.refuse) return json({ error: { errors: [{ reason: "forbiddenForNonOrganizer" }] } }, state.refuse);
    const held = id ? items.get(id) : undefined, input = body ? JSON.parse(body) : {};
    if (id && (!held || req.headers["if-match"] !== held.etag)) return json({}, 412);
    if (req.method === "DELETE") { items.delete(id!); res.writeHead(204); return void res.end(); }
    const saved = { status: "confirmed", organizer: { email: "owner@example.test", self: true }, iCalUID: `${input.id}@google`, ...held, ...input, etag: tag() };
    items.set(saved.id, saved); return json(saved);
  });
  return { calendars, writes, mails, state, server, tag };
}

async function main() {
  assert.equal(process.env.ENVIRONMENT, "test", "Use a disposable test database");
  const google = fakeGoogle(), realFetch = globalThis.fetch, flags = { ...config.api }, owners: string[] = [];
  await new Promise<void>(resolve => google.server.listen(0, "127.0.0.1", resolve));
  const { port } = google.server.address() as { port: number };
  globalThis.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    assert.ok(["https://www.googleapis.com", "https://oauth2.googleapis.com", "https://tasks.googleapis.com"].includes(url.origin), `Unexpected request to ${url.origin}`);
    // Google's answer names the address that was asked; readers refuse any other.
    return realFetch(`http://127.0.0.1:${port}${url.pathname}${url.search}`, init).then(response => Object.defineProperty(response, "url", { value: url.href }));
  };
  config.api.providerOrganizerEditsEnabled = true;
  const app = express(); app.use(express.json()); app.use(requireAuth);
  app.post("/events", handlerCreateEvent); app.patch("/events", handlerUpdateEvent); app.delete("/events", handlerRemoveEvent);
  app.post("/events/:eventId/scope", handlerEventScope);
  app.get("/events/:eventId/delivery", handlerGetEventDelivery);
  app.post("/events/:eventId/delivery/:operationId/discard", handlerDiscardEventChange);
  app.use(middlewareErrorHandler);
  const api = app.listen(0, "127.0.0.1"); await new Promise<void>(resolve => api.once("listening", resolve));
  const origin = `http://127.0.0.1:${(api.address() as { port: number }).port}`;

  async function person(name: string) {
    const id = `discard-${name}-${randomUUID()}`, token = issueMemberToken(); owners.push(id);
    await db.insert(user).values({ id, name, email: `${id}@federated.invalid`, isExternal: true }); await replaceMemberToken(id, token.tokenHash);
    return { id, ask: async (method: string, path: string, body?: unknown) => {
      const response = await realFetch(origin + path, { method, headers: { authorization: `Bearer ${token.raw}`, "content-type": "application/json", [CLIENT_VERSION_HEADER]: PRODUCT_VERSION }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: response.status, body: await response.json() };
    } };
  }

  /** A person with two Google calendars. `typed`: events carry the time model that occurrence edits need. */
  async function setup({ typed = false } = {}) {
    Object.assign(google.state, { refuse: 0, down: false, revoked: false, lost: false, missing: 0, entry: {}, meanwhile: undefined, reading: undefined }); google.calendars.clear();
    config.api.eventTimeEditsEnabled = typed;
    const owner = await person("owner"), accountID = randomUUID();
    const tokens = () => ({ accessToken: "access", refreshToken: "refresh", accessTokenExpiresAt: new Date(Date.now() + HOUR), scope: SCOPE });
    await db.insert(account).values({ id: randomUUID(), userId: owner.id, providerId: "google", accountId: accountID, ...tokens() });
    const link = async (id: string) => { google.calendars.set(id, new Map()); return (await importExternalCalendar("google", owner.id, accountID, "Fixture", { externalId: id, name: id, color: "#112233" })).id; };
    const home = await link(HOME), other = await link("other"), items = google.calendars.get(HOME)!;
    const pull = () => syncProvider(googleAdapter, owner.id, { id: accountID, label: "Fixture" });
    const put = (item: Item) => { items.set(item.id, { status: "confirmed", iCalUID: `${item.id}@google`, organizer: { email: "owner@example.test", self: true }, ...item, etag: google.tag() }); };
    const event = async (id: string) => (await db.select().from(events).where(eq(events.id, id)))[0]!;
    const mapped = async (externalID: string) => (await db.select().from(externalEvents).where(and(eq(externalEvents.calendarID, home), eq(externalEvents.externalEventID, externalID))))[0];
    const local = async (externalID: string) => event((await mapped(externalID))!.eventID);
    const calendarsOf = async (id: string) => (await db.select().from(calendarEvents).where(eq(calendarEvents.eventID, id))).map(row => row.calendarID);
    const rows = (id: string) => db.select().from(eventOutbox).where(eq(eventOutbox.eventID, id)).orderBy(eventOutbox.createdAt, eventOutbox.position);
    const row = async (operationID: string) => (await db.select().from(eventOutbox).where(eq(eventOutbox.id, operationID)))[0]!;
    const targets = async (id: string, who = owner): Promise<EventDeliveryTarget[]> => EventDeliverySchema.parse((await who.ask("GET", `/events/${id}/delivery`)).body).targets;
    const target = async (id: string, calendar = home) => (await targets(id)).find(item => item.calendarId === calendar)!;
    const press = (id: string, operationID: string, expectedRevision: number, who = owner) => who.ask("POST", `/events/${id}/delivery/${operationID}/discard`, { expectedRevision });
    /** Presses Discard as offered, and proves nothing was written and nobody mailed. */
    const discard = async (id: string, offered: Partial<NonNullable<EventDeliveryTarget["discard"]>>) => {
      const before = await target(id), sent = [google.writes.length, google.mails.length];
      assert.deepEqual({ ...before.discard, revision: undefined }, { drops: null, ...offered, revision: undefined });
      const answer = await press(id, before.operationId!, before.discard!.revision); assert.equal(answer.status, 200, JSON.stringify(answer.body));
      const after = EventDeliverySchema.parse(answer.body).targets.find(item => item.operationId === before.operationId);
      if (offered.effect !== "remove") { assert.equal(after?.discarded, true); assert.equal(after?.discard, undefined); }
      assert.deepEqual([(await row(before.operationId!)).status, (await row(before.operationId!)).errorCode], ["not-needed", "change-discarded"]);
      assert.deepEqual([google.writes.length, google.mails.length], sent, "a discard writes nothing and mails nobody");
      return before.operationId!;
    };
    const change = async (patch: object, id: string) => owner.ask("PATCH", "/events", { id, expectedRevision: (await event(id)).revision, patch });
    /** Google got another version while the person's change was on its way. */
    const overtaken = (id: string, values: Item) => { google.state.meanwhile = () => put({ ...items.get(id), ...values }); };
    const signIn = async () => { google.state.revoked = false; assert.ok(await updateOAuthTokens(owner.id, "google", accountID, tokens())); await markOAuthAccountActive(owner.id, "google", accountID); };
    return { owner, accountID, home, other, items, pull, put, event, mapped, local, calendarsOf, rows, row, targets, target, press, discard, change, overtaken, signIn };
  }
  const at = (ms: number) => new Date(ms).toISOString();
  const start = Math.floor(Date.now() / DAY) * DAY + 7 * DAY + 9 * HOUR;
  const plain = { id: "plain", summary: "Google", description: "Notes", start: { dateTime: at(start) }, end: { dateTime: at(start + HOUR) } };
  const fresh = (f: Awaited<ReturnType<typeof setup>>, id: string) => ({ id, creatorID: f.owner.id, isCanceled: false, title: "New", color: "#112233", start: at(start), end: at(start + HOUR), isAllDay: false, description: null, location: null, organizer: "", recurrence: null, url: null, calendars: [f.home], originCalendarID: f.home });
  /** An imported event whose saved edit met another version at Google. */
  async function conflicted(patch: object = { title: "Mine", location: "Room" }) {
    const f = await setup(); f.put(plain); await f.pull(); const { id } = await f.local("plain");
    f.overtaken("plain", { summary: "Theirs" }); await f.change(patch, id);
    assert.deepEqual([(await f.event(id)).title, (await f.target(id)).status], ["Mine", "conflict"]);
    return { ...f, id };
  }

  try {
    // A conflict that nothing else could settle: the event shows what Google holds, and works as before.
    {
      const f = await conflicted(), operation = await f.discard(f.id, { effect: "revert", drops: ["title", "location"] });
      const seen = async () => { const { title, location, deletedAt } = await f.event(f.id); return [title, location, deletedAt]; };
      assert.deepEqual(await seen(), ["Theirs", null, null]); assert.equal((await f.mapped("plain"))!.etag, f.items.get("plain")!.etag);
      const { revision } = await f.event(f.id);
      const again = await f.press(f.id, operation, revision - 1); assert.equal(again.status, 200, "a repeated request answers with the state");
      await f.pull(); assert.equal((await f.event(f.id)).revision, revision, "the next pull has nothing to change");
      assert.equal((await f.change({ title: "Next" }, f.id)).status, 200); assert.equal(f.items.get("plain")!.summary, "Next", "the next edit reaches Google");
      assert.equal((await f.press(f.id, operation, revision)).status, 200); assert.deepEqual(await seen(), ["Next", null, null], "a late repeat does not drop a newer edit");
    }
    // Two presses at once drop it once.
    {
      const f = await conflicted(), { operationId, discard } = await f.target(f.id);
      const answers = await Promise.all([1, 2].map(() => f.press(f.id, operationId!, discard!.revision)));
      assert.deepEqual(answers.map(answer => answer.status), [200, 200]); assert.equal((await f.event(f.id)).title, "Theirs");
    }
    // Only the person whose change it is, for the revision they saw, and only when Google answers.
    {
      const f = await conflicted(), { operationId, discard } = await f.target(f.id), kept = async () => assert.deepEqual([(await f.event(f.id)).title, (await f.row(operationId!)).status], ["Mine", "conflict"]);
      const editor = await person("editor"), viewer = await person("viewer"), stranger = await person("stranger");
      await db.insert(calendarMembers).values([{ calendarID: f.home, userID: editor.id, role: "editor" }, { calendarID: f.home, userID: viewer.id, role: "viewer" }]);
      for (const who of [editor, viewer, stranger]) {
        assert.equal((await f.press(f.id, operationId!, discard!.revision, who)).status, 404); await kept();
        if (who !== stranger) assert.equal((await f.targets(f.id, who)).some(item => item.discard), false);
      }
      assert.equal((await f.press(f.id, operationId!, discard!.revision + 1)).status, 409); await kept();
      assert.equal((await f.owner.ask("POST", `/events/${f.id}/delivery/${operationId}/discard`, {})).status, 400); await kept();
      google.state.down = true; const failed = await f.press(f.id, operationId!, discard!.revision);
      assert.deepEqual([failed.status, failed.body.code], [503, "event-discard-unavailable"]); await kept(); google.state.down = false;
      // Tried again and refused again while Google was read: still offered, but no longer the change that was asked about.
      google.state.reading = async () => { google.state.reading = undefined; await db.update(eventOutbox).set({ attempts: 2 }).where(eq(eventOutbox.id, operationId!)); };
      const retried = await f.press(f.id, operationId!, discard!.revision); assert.deepEqual([retried.status, retried.body.code], [409, "event-discard-stale"]); await kept();
      assert.ok((await f.target(f.id)).discard);
      // The change moved on while Google was read.
      google.state.reading = async () => { google.state.reading = undefined; await db.update(eventOutbox).set({ status: "retry" }).where(eq(eventOutbox.id, operationId!)); };
      const moved = await f.press(f.id, operationId!, discard!.revision); assert.deepEqual([moved.status, moved.body.code], [409, "event-discard-stale"]);
      assert.deepEqual([(await f.event(f.id)).title, (await f.row(operationId!)).status], ["Mine", "retry"]);
      await db.update(eventOutbox).set({ status: "conflict" }).where(eq(eventOutbox.id, operationId!));
      // The calendar became read-only for them in Musubi.
      await db.update(calendarMembers).set({ role: "viewer" }).where(and(eq(calendarMembers.calendarID, f.home), eq(calendarMembers.userID, f.owner.id)));
      assert.equal((await f.target(f.id)).discard, undefined); assert.equal((await f.press(f.id, operationId!, discard!.revision)).status, 409); await kept();
    }
    // Sent, being sent, perhaps sent or still going out by itself: not offered, and refused when asked.
    {
      const f = await conflicted(), { operationId, discard } = await f.target(f.id), row = await f.row(operationId!);
      for (const [name, values] of Object.entries({
        "waiting": { status: "pending" }, "going out": { status: "attempting", leaseToken: randomUUID() }, "unconfirmed": { status: "unconfirmed", uncertain: true }, "will retry": { status: "retry" },
        "perhaps written": { uncertain: true }, "blocked after a lost answer": { status: "blocked", uncertain: true }, "sent": { status: "completed" }, "outcome unknown": { status: "blocked", errorCode: "create-outcome-unknown" },
      } as Record<string, Partial<typeof row>>)) {
        await db.update(eventOutbox).set({ ...row, ...values }).where(eq(eventOutbox.id, row.id));
        assert.equal((await f.target(f.id)).discard, undefined, name); assert.equal((await f.press(f.id, row.id, discard!.revision)).status, 409, name);
        assert.equal((await f.event(f.id)).title, "Mine", name);
      }
    }
    // A later edit waits behind it: neither is dropped.
    {
      const f = await setup(); f.put(plain); await f.pull(); const { id } = await f.local("plain"); google.state.refuse = 403;
      await f.change({ title: "Mine" }, id); const first = await f.target(id); assert.ok(first.discard, JSON.stringify(first)); await f.change({ description: "Later" }, id); assert.equal((await f.rows(id)).length, 2);
      assert.ok((await f.targets(id)).every(item => !item.discard)); assert.equal((await f.press(id, first.operationId!, first.discard.revision)).status, 409);
      const { title, description } = await f.event(id); assert.deepEqual([title, description], ["Mine", "Later"]);
    }
    // Deleted at Google meanwhile: the event goes, as after a pull.
    {
      const f = await conflicted(); f.items.delete("plain"); await f.discard(f.id, { effect: "revert", drops: ["title", "location"] });
      assert.ok((await f.event(f.id)).deletedAt);
    }
    // A calendar the account lost answers 404 for everything: that is no deletion, whatever the change was.
    for (const change of ["edit", "delete", "create"]) {
      const f = await setup(); let id: string = randomUUID();
      if (change === "create") { google.state.refuse = 403; await f.owner.ask("POST", "/events", fresh(f, id)); }
      else {
        f.put(plain); await f.pull(); id = (await f.local("plain")).id; f.overtaken("plain", { summary: "Theirs" });
        if (change === "edit") await f.change({ title: "Mine" }, id); else await f.owner.ask("DELETE", "/events", { id, expectedRevision: (await f.event(id)).revision });
      }
      const { operationId, discard } = await f.target(id), before = [await f.event(id), await f.row(operationId!), await f.calendarsOf(id)]; assert.ok(discard);
      const unproven: Record<string, Partial<typeof google.state>> = {
        "lost": { lost: true }, "only free/busy left": { missing: 2, entry: { accessRole: "freeBusyReader" } }, "an unknown role": { missing: 2, entry: { accessRole: "other" } },
        "removed from the list": { missing: 2, entry: { deleted: true } }, "another calendar": { missing: 2, entry: { id: "another" } },
        // Nothing holds a new event, so only a change to an existing one can be seen again.
        ...(change === "create" ? {} : { "seen again by the second read": { missing: 1 } }),
      };
      for (const [name, state] of Object.entries(unproven)) {
        Object.assign(google.state, state); const answer = await f.press(id, operationId!, discard.revision);
        assert.deepEqual([answer.status, answer.body.code], [503, "event-discard-unavailable"], `${change}: ${name}`);
        assert.deepEqual([await f.event(id), await f.row(operationId!), await f.calendarsOf(id)], before, `${change}: ${name}`);
        Object.assign(google.state, { lost: false, missing: 0, entry: {} });
      }
      assert.equal((await f.press(id, operationId!, discard.revision)).status, 200, change);
    }
    // A delete that met a newer version brings the event back; one whose event is gone at Google stays deleted.
    for (const gone of [false, true]) {
      const f = await setup(); f.put(plain); await f.pull(); const { id, revision } = await f.local("plain");
      f.overtaken("plain", { summary: "Theirs" }); await f.owner.ask("DELETE", "/events", { id, expectedRevision: revision });
      const [row] = await f.rows(id); assert.equal(row!.status, "conflict"); assert.ok((await f.event(id)).deletedAt);
      if (gone) f.items.delete("plain"); await f.discard(id, { effect: "restore" });
      const event = await f.event(id); assert.deepEqual([event.deletedAt === null, await f.calendarsOf(id)], gone ? [false, []] : [true, [f.home]]);
      if (!gone) { assert.equal(event.title, "Theirs"); await f.pull(); assert.equal((await db.select().from(events).where(eq(events.creatorID, f.owner.id))).length, 1); assert.equal((await f.change({ title: "Next" }, id)).status, 200); assert.equal(f.items.get("plain")!.summary, "Next"); }
    }
    // A move that never left returns to its calendar, and nothing is created in the other one.
    {
      const f = await setup(); f.put(plain); await f.pull(); const { id } = await f.local("plain");
      f.overtaken("plain", { summary: "Theirs" }); await f.change({ calendars: [f.other] }, id);
      assert.deepEqual(await f.calendarsOf(id), [f.other]); assert.deepEqual((await f.rows(id)).map(row => [row.action, row.status]).sort(), [["create", "pending"], ["delete", "conflict"]]);
      await f.discard(id, { effect: "move-back" });
      assert.deepEqual([await f.calendarsOf(id), (await f.event(id)).title], [[f.home], "Theirs"]); assert.ok((await f.rows(id)).every(row => row.status === "not-needed"));
      for (const row of await f.rows(id)) await deliverEventOutbox(row.id, getAdapter); await f.pull();
      assert.equal(google.calendars.get("other")!.size, 0); assert.deepEqual(await f.calendarsOf(id), [f.home]);
      assert.equal((await db.select().from(events).where(eq(events.creatorID, f.owner.id))).length, 1);
    }
    // A move whose event is gone at home cannot return there: nothing changes.
    {
      const f = await setup(); f.put(plain); await f.pull(); const { id } = await f.local("plain");
      f.overtaken("plain", { summary: "Theirs" }); await f.change({ calendars: [f.other] }, id); f.items.delete("plain");
      const { operationId, discard } = await f.target(id); assert.equal((await f.press(id, operationId!, discard!.revision)).status, 409); assert.deepEqual(await f.calendarsOf(id), [f.other]);
    }
    // A new event Google refused goes, once Google confirms it holds none.
    for (const exists of [false, true]) {
      const f = await setup(), id = randomUUID(); google.state.refuse = 403;
      await f.owner.ask("POST", "/events", fresh(f, id));
      const { operationId, discard } = await f.target(id); assert.equal(discard?.effect, "remove", JSON.stringify(await f.rows(id)));
      if (!exists) { await f.discard(id, { effect: "remove" }); assert.ok((await f.event(id)).deletedAt); assert.deepEqual(await f.calendarsOf(id), []); continue; }
      const { googleEventCreateID } = await import("./event_create_identity"); f.put({ ...plain, id: googleEventCreateID({ operationID: operationId! }), extendedProperties: { private: { musubiOperationID: operationId! } } });
      assert.equal((await f.press(id, operationId!, discard!.revision)).status, 409); assert.equal((await f.event(id)).deletedAt, null);
    }

    // A whole repeating event keeps its rule and takes Google's content.
    {
      const f = await setup(); f.put({ ...plain, start: { ...plain.start, timeZone: "Etc/UTC" }, end: { ...plain.end, timeZone: "Etc/UTC" }, recurrence: ["RRULE:FREQ=DAILY;COUNT=5"] }); await f.pull(); const before = await f.local("plain");
      f.overtaken("plain", { summary: "Theirs" }); await f.owner.ask("PATCH", "/events", (update => ({ ...update, scopeEdit: { updates: [update], creates: [] } }))({ id: before.id, expectedRevision: before.revision, patch: { title: "Mine" } }));
      assert.equal((await f.target(before.id)).status, "conflict"); await f.discard(before.id, { effect: "revert", drops: ["title"] });
      const { title, recurrence } = await f.event(before.id); assert.deepEqual([title, recurrence], ["Theirs", before.recurrence]);
    }
    // One occurrence. Google still has it as the series says: no exception is kept, and a later one is taken again.
    const series = { ...plain, id: "series", start: { ...plain.start, timeZone: "Etc/UTC" }, end: { ...plain.end, timeZone: "Etc/UTC" }, recurrence: ["RRULE:FREQ=DAILY;COUNT=5"] };
    const slot = start + DAY, instance = { ...series, id: "instance", recurrence: undefined, recurringEventId: "series", originalStartTime: { dateTime: at(slot) }, start: { dateTime: at(slot), timeZone: "Etc/UTC" }, end: { dateTime: at(slot + HOUR), timeZone: "Etc/UTC" } };
    const occurrence = async (f: Awaited<ReturnType<typeof setup>>, body: object, child?: { revision: number }) => {
      const master = await f.local("series");
      const saved = await f.owner.ask("POST", `/events/${master.id}/scope`, { operationID: randomUUID(), expectedRevision: master.revision, scope: "occurrence", originalStart: { kind: "instant", value: at(slot) }, expectedOccurrenceRevision: child?.revision ?? null, ...body });
      assert.equal(saved.status, 200, JSON.stringify(saved.body)); const [row] = await db.select().from(eventOutbox).where(and(eq(eventOutbox.userID, f.owner.id), eq(eventOutbox.status, "pending")));
      return { id: row!.eventID, deliver: async () => (await deliverEventOutbox(row!.id, getAdapter))?.status };
    };
    for (const later of ["pull", "edit"]) {
      const f = await setup({ typed: true }); f.put(series); await f.pull(); f.put(instance);
      const { id, deliver } = await occurrence(f, { action: "update", patch: { title: "Mine" } }); google.state.meanwhile = () => f.put(instance);
      assert.equal(await deliver(), "conflict"); await f.discard(id, { effect: "revert", drops: ["title"] });
      assert.ok((await f.event(id)).deletedAt); assert.equal(await f.mapped("instance"), undefined); assert.equal((await f.local("series")).title, "Google");
      if (later === "pull") { f.put({ ...instance, summary: "Theirs" }); await f.pull(); const event = await f.local("instance"); assert.deepEqual([event.id, event.title, event.deletedAt], [id, "Theirs", null]); }
      else {
        const next = await occurrence(f, { action: "update", patch: { title: "Next" } }); assert.equal(await next.deliver(), "completed");
        assert.equal(f.items.get("instance")!.summary, "Next"); assert.deepEqual([(await f.event(next.id)).title, (await f.event(next.id)).deletedAt], ["Next", null]);
      }
    }
    // One occurrence Google holds as an exception takes that version, after an edit and after a cancellation.
    for (const [edit, effect] of [[{ action: "update", patch: { title: "Mine" } }, "revert"], [{ action: "delete" }, "restore"]] as const) {
      const f = await setup({ typed: true }); f.put(series); f.put({ ...instance, summary: "Exception" }); await f.pull(); const child = await f.local("instance");
      const { id, deliver } = await occurrence(f, edit, child); assert.equal(id, child.id); f.overtaken("instance", { summary: "Theirs" });
      assert.equal(await deliver(), "conflict"); await f.discard(id, { effect, drops: effect === "revert" ? ["title"] : null });
      const event = await f.event(id); assert.deepEqual([event.title, event.deletedAt, event.isCanceled], ["Theirs", null, false]);
    }

    // An occurrence Google no longer returns says nothing about its series: the change is kept.
    {
      const f = await setup({ typed: true }); f.put(series); f.put({ ...instance, summary: "Exception" }); await f.pull(); const child = await f.local("instance");
      const { id, deliver } = await occurrence(f, { action: "update", patch: { title: "Mine" } }, child); f.overtaken("instance", { summary: "Theirs" }); assert.equal(await deliver(), "conflict");
      f.items.delete("instance"); const { operationId, discard } = await f.target(id), answer = await f.press(id, operationId!, discard!.revision);
      assert.deepEqual([answer.status, answer.body.code], [503, "event-discard-unavailable"]);
      const event = await f.event(id); assert.deepEqual([event.title, event.deletedAt, (await f.row(operationId!)).status], ["Mine", null, "conflict"]);
    }

    // A change that waits for the series keeps a stopped one of its occurrence from being dropped, until it is settled.
    {
      const f = await setup({ typed: true }); f.put(series); f.put({ ...instance, summary: "Exception" }); await f.pull(); const child = await f.local("instance"), master = await f.local("series");
      const { id, deliver } = await occurrence(f, { action: "update", patch: { title: "Mine" } }, child); f.overtaken("instance", { summary: "Theirs" }); assert.equal(await deliver(), "conflict");
      const { operationId, discard } = await f.target(id); assert.ok(discard);
      // Edits refuse to queue this pair, so the waiting row is stored directly.
      const waiting = randomUUID(); await db.insert(eventOutbox).values({ ...await f.row(operationId!), id: waiting, mutationID: randomUUID(), eventID: master.id, externalEventID: "series", status: "pending", errorCode: null });
      assert.equal((await f.target(id)).discard, undefined); assert.equal((await f.press(id, operationId!, discard.revision)).status, 409);
      assert.deepEqual([(await f.event(id)).title, (await f.row(operationId!)).status, (await f.row(waiting)).status], ["Mine", "conflict", "pending"]);
      await db.update(eventOutbox).set({ status: "completed" }).where(eq(eventOutbox.id, waiting));
      await f.discard(id, { effect: "revert", drops: ["title"] }); assert.equal((await f.event(id)).title, "Theirs");
    }

    // Meetings with guests: nobody hears about a discarded change.
    const time = { kind: "zoned", timeZone: "Etc/UTC", startLocal: at(start).slice(0, 23), endLocal: at(start + HOUR).slice(0, 23) };
    const meeting = async (late: boolean, edit?: object) => {
      const f = await setup(), eventID = randomUUID(); let operationID = randomUUID();
      const make = { operationID, eventID, calendarID: f.home, provider: "google", sendUpdates: "all" };
      await queueProviderOrganizer(f.owner.id, { ...make, action: "create", time, content: { title: "Meeting", description: "Notes", location: "Room" }, guests: [{ email: "guest@example.test", optional: false }], color: "#112233" });
      if (edit) {
        assert.equal((await deliverEventOutbox(operationID, getAdapter))?.status, "completed"); operationID = randomUUID();
        await queueProviderOrganizer(f.owner.id, { ...make, operationID, expectedRevision: (await f.event(eventID)).revision, expectedStateVersion: (await getOwnProviderEventObservation(f.owner.id, eventID)).version, ...edit });
      }
      if (late) await db.update(eventOutbox).set({ createdAt: new Date(Date.now() - 2 * DAY) }).where(eq(eventOutbox.id, operationID));
      google.state.revoked = true; await db.update(account).set({ accessTokenExpiresAt: new Date(0) }).where(eq(account.accountId, f.accountID));
      await deliverEventOutbox(operationID, getAdapter); assert.deepEqual([(await f.row(operationID)).status, (await f.row(operationID)).errorCode], ["blocked", "provider-reconnect-required"]);
      return { ...f, id: eventID, operationID };
    };
    // A held new meeting goes even without access: Google never got it, so there is nothing to read.
    {
      const f = await meeting(true), mails = google.mails.length; await f.discard(f.id, { effect: "remove" });
      assert.ok((await f.event(f.id)).deletedAt); assert.deepEqual(await f.calendarsOf(f.id), []);
      await f.signIn(); await deliverEventOutbox(f.operationID, getAdapter); await f.pull(); assert.deepEqual([google.mails.length, f.items.size], [mails, 0], "a new sign-in sends nothing");
    }
    // A held update needs Google read, so it waits for the sign-in; then the meeting is as the guests know it.
    for (const [edit, effect] of [[{ action: "update", patch: { title: "Mine" } }, "revert"], [{ action: "delete" }, "restore"]] as const) {
      const f = await meeting(true, edit), held = await f.target(f.id);
      assert.equal((await f.press(f.id, held.operationId!, held.discard!.revision)).status, 503); assert.equal((await f.row(f.operationID)).status, "blocked");
      await f.signIn(); await f.discard(f.id, { effect, drops: effect === "revert" ? ["title"] : null });
      const event = await f.event(f.id); assert.deepEqual([event.title, event.deletedAt, await f.calendarsOf(f.id)], ["Meeting", null, [f.home]]);
      const mails = google.mails.length; await deliverEventOutbox(f.operationID, getAdapter); assert.equal(google.mails.length, mails);
    }
    // Dispatched once: perhaps the guests have it.
    {
      const f = await meeting(true), row = await f.row(f.operationID);
      await db.update(eventOutbox).set({ payload: { ...row.payload, organizer: { ...row.payload.organizer!, dispatch: { kind: "google-organizer-dispatch", version: 1, startedAt: at(Date.now()) } } } as typeof row.payload }).where(eq(eventOutbox.id, row.id));
      assert.equal((await f.target(f.id)).discard, undefined); assert.equal((await f.press(f.id, row.id, 1)).status, 409); assert.equal((await f.event(f.id)).deletedAt, null);
    }
  } finally {
    globalThis.fetch = realFetch; Object.assign(config.api, flags);
    for (const owner of owners) await db.delete(user).where(eq(user.id, owner));
    for (const server of [google.server, api]) await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
    await db.$client.end();
  }
  console.log("Discarding an unsent event change: OK");
}

main().catch(error => { console.error(error); process.exitCode = 1; });
