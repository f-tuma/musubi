import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import express from "express";
import { and, eq, isNull } from "drizzle-orm";
import { config } from "@musubi/config";
import {
  db, eventOutbox, events, externalEvents, importExternalCalendar, replaceExternalEventResource, replaceMemberToken, saveCaldavAccount, user,
} from "@musubi/db";
import { CLIENT_VERSION_HEADER, EventDeliverySchema, PRODUCT_VERSION, type EventDiscardEffect, type EventDiscardField } from "@musubi/types";
import { issueMemberToken } from "../federation_tokens";
import { handlerDiscardEventChange, handlerGetEventDelivery } from "../handlers/event_delivery";
import { handlerCreateEvent, handlerEventScope, handlerRemoveEvent } from "../handlers/events";
import { middlewareErrorHandler } from "../middleware/error_handler";
import { requireAuth } from "../middleware/require_auth";
import { caldavAdapter } from "./adapters/caldav";
import { normalizeCaldavResource } from "./adapters/caldav_time";
import { encryptSecret } from "./crypto";
import { deliverEventOutbox } from "./event_delivery";
import { eventResourceObservation } from "./event_projection";

const lines = (...text: string[]) => text.join("\r\n");
const component = (...text: string[]) => lines("BEGIN:VEVENT", "UID:family", ...text, "END:VEVENT");
const file = (...parts: string[]) => lines("BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Fixture//EN", ...parts, "END:VCALENDAR", "");
const MASTER = ["DTSTART;TZID=Europe/Prague:20270329T090000", "DTEND;TZID=Europe/Prague:20270329T100000"];
const single = (title: string) => file(component(...MASTER, `SUMMARY:${title}`));
const series = (title: string, ...children: string[]) => file(component(...MASTER, "RRULE:FREQ=DAILY;COUNT=4", `SUMMARY:${title}`), ...children);
const child = (title: string) => component("RECURRENCE-ID;TZID=Europe/Prague:20270330T090000", "DTSTART;TZID=Europe/Prague:20270330T140000", "DTEND;TZID=Europe/Prague:20270330T150000", `SUMMARY:${title}`);
const SLOT = { kind: "instant", value: "2027-03-30T07:00:00.000Z" };

async function main() {
  assert.equal(process.env.ENVIRONMENT, "test", "Use a disposable test database");
  let data: string | null = null, version = 0, meanwhile: string | null | undefined, lost = false, missing = 0;
  const writes: string[] = [], etag = () => `"v${version}"`;
  /** The calendar holds another version, or null once the event was deleted. */
  const hold = (value: string | null) => { data = value; version++; };
  const server = createServer(async (req, res) => {
    let body = ""; for await (const chunk of req) body += chunk;
    // A collection that was lost, moved or renamed has no address left, nor have its resources.
    if (lost) { res.writeHead(404); return void res.end(); }
    if (req.method === "PROPFIND") {
      res.writeHead(207, { "content-type": "application/xml" });
      return void res.end(`<d:multistatus xmlns:d="DAV:"><d:response><d:href>${req.url}</d:href><d:propstat><d:prop><d:current-user-privilege-set>${["read", "write-content", "bind", "unbind"].map(name => `<d:privilege><d:${name}/></d:privilege>`).join("")}</d:current-user-privilege-set></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`);
    }
    if (req.method === "GET") {
      if (missing) { missing--; res.writeHead(404); return void res.end(); }
      if (data === null || !req.url!.endsWith("/family.ics")) { res.writeHead(404); return void res.end(); }
      res.writeHead(200, { "content-type": "text/calendar", etag: etag() }); return void res.end(data);
    }
    writes.push(req.method!);
    if (meanwhile !== undefined) { hold(meanwhile); meanwhile = undefined; }
    if (data === null || req.headers["if-match"] !== etag()) { res.writeHead(412); return void res.end(); }
    hold(req.method === "DELETE" ? null : body); res.writeHead(204, data === null ? {} : { etag: etag() }); res.end();
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const provider = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const app = express(); app.use(express.json()); app.use(requireAuth);
  app.post("/events", handlerCreateEvent); app.delete("/events", handlerRemoveEvent); app.post("/events/:eventId/scope", handlerEventScope);
  app.get("/events/:eventId/delivery", handlerGetEventDelivery); app.post("/events/:eventId/delivery/:operationId/discard", handlerDiscardEventChange);
  app.use(middlewareErrorHandler);
  const api = app.listen(0, "127.0.0.1"); await new Promise<void>(resolve => api.once("listening", resolve));
  const origin = `http://127.0.0.1:${(api.address() as { port: number }).port}`, enabled = config.api.eventTimeEditsEnabled, owners: string[] = [];
  config.api.eventTimeEditsEnabled = true;

  /** A person whose calendar holds one resource, already pulled. */
  async function setup(held: string) {
    writes.length = 0; lost = false; missing = 0; meanwhile = undefined; hold(held);
    const owner = `discard-caldav-${randomUUID()}`, token = issueMemberToken(); owners.push(owner);
    await db.insert(user).values({ id: owner, name: "Owner", email: `${owner}@federated.invalid`, isExternal: true }); await replaceMemberToken(owner, token.tokenHash);
    const account = await saveCaldavAccount(owner, `${provider}/`, "fixture", encryptSecret("fixture")), collection = `${provider}/collection/`, resource = `${collection}family.ics`;
    const calendar = await importExternalCalendar("caldav", owner, account.id, "Fixture", { externalId: collection, name: "Fixture", color: "#7A8BA3", supportsEvents: true });
    const pull = () => replaceExternalEventResource("caldav", owner, calendar.id, collection, resource,
      normalizeCaldavResource({ url: resource, etag: etag(), data: data! }).map(item => eventResourceObservation(item, "#7A8BA3")));
    const ask = async (method: string, path: string, body?: unknown) => {
      const response = await fetch(origin + path, { method, headers: { authorization: `Bearer ${token.raw}`, "content-type": "application/json", [CLIENT_VERSION_HEADER]: PRODUCT_VERSION }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: response.status, body: await response.json() };
    };
    const shown = () => db.select().from(events).where(and(eq(events.creatorID, owner), isNull(events.deletedAt)));
    const titles = async () => (await shown()).map(event => `${event.seriesID ? event.isCanceled ? "canceled " : "one " : ""}${event.title}`).sort();
    const root = async () => (await db.select().from(events).where(and(eq(events.creatorID, owner), isNull(events.seriesID))))[0]!;
    const one = async () => (await shown()).find(event => event.seriesID);
    /** Saves an edit and delivers it once, as the worker does. */
    const send = async (method: string, path: string, body: object) => {
      const answer = await ask(method, path, body); assert.ok(answer.status === 200 || answer.body.localCommitted, JSON.stringify(answer.body));
      const waiting = await db.select().from(eventOutbox).where(and(eq(eventOutbox.userID, owner), eq(eventOutbox.status, "pending")));
      for (const row of waiting) await deliverEventOutbox(row.id, () => caldavAdapter);
    };
    const scope = async (value: object) => send("POST", `/events/${(await root()).id}/scope`, { operationID: randomUUID(), expectedRevision: (await root()).revision, ...value });
    const occurrence = async (value: object) => scope({ scope: "occurrence", originalStart: SLOT, expectedOccurrenceRevision: (await one())?.revision ?? null, ...value });
    /** Discards the one change that met another version, and proves the calendar was not written. */
    const discard = async (effect: EventDiscardEffect, drops: EventDiscardField[] | null) => {
      const [row, ...others] = await db.select().from(eventOutbox).where(and(eq(eventOutbox.userID, owner), eq(eventOutbox.status, "conflict")));
      assert.ok(row); assert.equal(others.length, 0);
      const { targets } = EventDeliverySchema.parse((await ask("GET", `/events/${row.eventID}/delivery`)).body), target = targets.find(item => item.operationId === row.id)!;
      assert.deepEqual({ ...target.discard, revision: undefined }, { effect, drops, revision: undefined });
      const sent = writes.length, press = () => ask("POST", `/events/${row.eventID}/delivery/${row.id}/discard`, { expectedRevision: target.discard!.revision });
      const answer = await press(); assert.equal(answer.status, 200, JSON.stringify(answer.body));
      const settled = await shown(); assert.equal((await press()).status, 200); assert.deepEqual(await shown(), settled, "a second press changes nothing");
      assert.equal(writes.length, sent, "a discard writes nothing");
      if (data !== null) { await pull(); assert.deepEqual((await shown()).map(event => event.revision), settled.map(event => event.revision), "the next pull has nothing to change"); }
    };
    const change = (patch: object) => scope({ scope: "series", action: "update", patch });
    await pull(); return { owner, calendarID: calendar.id, ask, send, pull, shown, titles, root, one, scope, occurrence, discard, change };
  }

  try {
    // One event: it shows the calendar's version, and the next edit is written over that one.
    {
      const f = await setup(single("Before")); meanwhile = single("Theirs"); await f.change({ title: "Mine", location: "Room" });
      assert.deepEqual(await f.titles(), ["Mine"]); await f.discard("revert", ["title", "location"]);
      assert.deepEqual([await f.titles(), (await f.root()).location], [["Theirs"], null]);
      await f.change({ title: "Next" }); assert.match(data!, /SUMMARY:Next/);
    }
    // A delete: the event comes back, or stays deleted when the calendar has none.
    for (const [gone, repeats] of [[false, false], [true, false], [false, true], [true, true]]) {
      const held = repeats ? series : single, f = await setup(held("Before")), { id, revision } = await f.root(); meanwhile = held("Theirs");
      if (repeats) await f.scope({ scope: "series", action: "delete" });
      else {
        // Only an event saved before time models were is deleted this way.
        await db.update(events).set({ timeModel: null }).where(eq(events.id, id));
        await f.send("DELETE", "/events", { id, expectedRevision: revision });
      }
      assert.deepEqual(await f.titles(), []);
      if (gone) hold(null); await f.discard("restore", null); assert.deepEqual(await f.titles(), gone ? [] : ["Theirs"]);
    }
    // A collection that is lost answers 404 for its resources too: that is no deletion, whatever the change was.
    for (const change of ["edit", "series", "create"]) {
      const f = await setup((change === "series" ? series : single)("Before")); let { id } = await f.root();
      if (change === "create") {
        id = randomUUID(); const time = { start: "2027-04-02T07:00:00.000Z", end: "2027-04-02T08:00:00.000Z" };
        await f.send("POST", "/events", { id, creatorID: f.owner, isCanceled: false, title: "New", color: "#7A8BA3", ...time, isAllDay: false, description: null, location: null, organizer: "", recurrence: null, url: null, calendars: [f.calendarID], originCalendarID: f.calendarID });
      } else { meanwhile = (change === "series" ? series : single)("Theirs"); await f.change({ title: "Mine" }); }
      const state = async () => [await f.shown(), await db.select().from(eventOutbox).where(eq(eventOutbox.userID, f.owner))];
      const target = EventDeliverySchema.parse((await f.ask("GET", `/events/${id}/delivery`)).body).targets[0]!, before = await state(); assert.ok(target.discard, JSON.stringify(before[1]));
      const press = () => f.ask("POST", `/events/${id}/delivery/${target.operationId}/discard`, { expectedRevision: target.discard!.revision });
      // Nothing holds a new event, so only a change to an existing one can be seen again by the second read.
      for (const once of change === "create" ? [false] : [false, true]) {
        if (once) missing = 1; else lost = true;
        const answer = await press(); assert.deepEqual([answer.status, answer.body.code], [503, "event-discard-unavailable"], `${change} ${once}`);
        assert.deepEqual(await state(), before, `${change} ${once}`); lost = false; missing = 0;
      }
      assert.equal((await press()).status, 200, change);
      assert.deepEqual(await f.titles(), [change === "create" ? "Before" : "Theirs"]);
    }
    // A whole series, with the exception the calendar has meanwhile.
    {
      const f = await setup(series("Before")); meanwhile = series("Theirs", child("Moved"));
      await f.change({ title: "Mine" }); assert.deepEqual(await f.titles(), ["Mine"]);
      await f.discard("revert", ["title"]); assert.deepEqual(await f.titles(), ["Theirs", "one Moved"]);
      await f.change({ title: "Next" }); assert.match(data!, /SUMMARY:Next/); assert.match(data!, /SUMMARY:Moved/);
    }
    // One occurrence the calendar holds as an exception.
    for (const deletes of [false, true]) {
      const f = await setup(series("Before", child("Moved"))); meanwhile = series("Before", child("Theirs"));
      await f.occurrence(deletes ? { action: "delete" } : { action: "update", patch: { title: "Mine" } });
      await (deletes ? f.discard("restore", null) : f.discard("revert", ["title"])); assert.deepEqual(await f.titles(), ["Before", "one Theirs"]);
      await f.occurrence({ action: "update", patch: { title: "Next" } }); assert.match(data!, /SUMMARY:Next/);
    }
    // Every occurrence is in the same file: a change that waits for another one keeps the stopped one from being dropped, until it is settled.
    {
      const f = await setup(series("Before", child("Moved"))); meanwhile = series("Theirs", child("Moved")); await f.change({ title: "Mine" });
      const [row] = await db.select().from(eventOutbox).where(and(eq(eventOutbox.userID, f.owner), eq(eventOutbox.status, "conflict"))), { id } = (await f.one())!; assert.notEqual(row!.eventID, id);
      const target = async () => EventDeliverySchema.parse((await f.ask("GET", `/events/${row!.eventID}/delivery`)).body).targets.find(item => item.operationId === row!.id)!, { discard } = await target(); assert.ok(discard);
      // Edits refuse to queue this pair, so the waiting row is stored directly.
      const waiting = randomUUID(); await db.insert(eventOutbox).values({ ...row!, id: waiting, mutationID: randomUUID(), eventID: id, status: "pending", errorCode: null });
      const before = await f.titles(); assert.equal((await target()).discard, undefined);
      assert.equal((await f.ask("POST", `/events/${row!.eventID}/delivery/${row!.id}/discard`, { expectedRevision: discard.revision })).status, 409); assert.deepEqual(await f.titles(), before);
      await db.update(eventOutbox).set({ status: "completed" }).where(eq(eventOutbox.id, waiting));
      await f.discard("revert", ["title"]); assert.deepEqual(await f.titles(), ["Theirs", "one Moved"]);
    }
    // One occurrence only this change set apart: the series fills it again, and a later pull or edit can set it apart.
    for (const [deletes, later] of [[false, "pull"], [false, "edit"], [true, "pull"], [true, "edit"]] as const) {
      const f = await setup(series("Before")); meanwhile = series("Theirs");
      await f.occurrence(deletes ? { action: "delete" } : { action: "update", patch: { title: "Mine" } });
      assert.deepEqual(await f.titles(), ["Before", deletes ? "canceled Before" : "one Mine"]);
      await (deletes ? f.discard("restore", null) : f.discard("revert", ["title"])); assert.deepEqual(await f.titles(), ["Theirs"]);
      if (later === "pull") { hold(series("Theirs", child("Later"))); await f.pull(); }
      else { await f.occurrence({ action: "update", patch: { title: "Later" } }); assert.match(data!, /SUMMARY:Later/); }
      assert.deepEqual(await f.titles(), ["Theirs", "one Later"]);
      assert.equal((await db.select().from(externalEvents).innerJoin(events, eq(events.id, externalEvents.eventID)).where(eq(events.creatorID, f.owner))).length, 2);
    }
  } finally {
    config.api.eventTimeEditsEnabled = enabled;
    for (const id of owners) await db.delete(user).where(eq(user.id, id));
    for (const item of [api, server]) await new Promise<void>(resolve => { item.close(() => resolve()); item.closeAllConnections(); });
    await db.$client.end();
  }
  console.log("Discarding an unsent CalDAV event change: OK");
}

main().catch(error => { console.error(error); process.exitCode = 1; });
