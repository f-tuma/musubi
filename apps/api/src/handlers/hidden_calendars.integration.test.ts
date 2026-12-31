import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import express from "express";
import { and, eq, inArray } from "drizzle-orm";
import { resolveEventTimeEdit } from "@musubi/calendar";
import { config } from "@musubi/config";
import { calendarMembers, createCalendar, createEvent, db, eventMutations, getEventSnapshot, replaceMemberToken, user } from "@musubi/db";
import { CLIENT_VERSION_HEADER, PRODUCT_VERSION } from "@musubi/types";
import { issueMemberToken } from "../federation_tokens";
import { middlewareErrorHandler } from "../middleware/error_handler";
import { requireAuth } from "../middleware/require_auth";
import { handlerCreateEvent, handlerEditEventTime, handlerForkEvent, handlerLinkEvent, handlerRemoveEvent, handlerUpdateEvent } from "./events";
import { handlerStream, notifyCalendarMembers } from "./stream";

type Name = "author" | "owner" | "guest";
type Answer = { status: number; body: Record<string, any> };
type Message = { type: string; payload: Record<string, any> };

/** One event in Home, Shared and Secret. The author sees Home and Shared, the
 * guest only Shared, the owner all three. Nobody is told of a calendar they are
 * not in, and no write of theirs takes the event out of it. */
async function main() {
  assert.equal(process.env.ENVIRONMENT, "test", "Requires a disposable test database");
  const run = randomUUID();
  const id = (name: Name) => `calendars-${name}-${run}`;
  const tokens = { author: issueMemberToken(), owner: issueMemberToken(), guest: issueMemberToken() };
  const names = Object.keys(tokens) as Name[];
  for (const name of names) {
    await db.insert(user).values({ id: id(name), name, email: `${id(name)}@federated.invalid`, isExternal: true });
    await replaceMemberToken(id(name), tokens[name].tokenHash);
  }
  const calendar = async (name: string, editors: Name[], creator: Name = "owner") => {
    const { id: calendarID } = await createCalendar({ creatorID: id(creator), name, color: "#112233" });
    for (const editor of editors) await db.insert(calendarMembers).values({ calendarID, userID: id(editor), role: "editor" });
    return calendarID;
  };
  const home = await calendar("Home", ["author"]);
  const shared = await calendar("Shared", ["author", "guest"]);
  const secret = await calendar("Secret", []);
  const own = await calendar("Own", [], "author");
  const all = [home, shared, secret];

  const app = express();
  app.use(express.json());
  app.post("/events", requireAuth, handlerCreateEvent);
  app.patch("/events", requireAuth, handlerUpdateEvent);
  app.delete("/events", requireAuth, handlerRemoveEvent);
  app.put("/events/:eventId/time", requireAuth, handlerEditEventTime);
  app.post("/events/:eventId/link", requireAuth, handlerLinkEvent);
  app.post("/events/:eventId/fork", requireAuth, handlerForkEvent);
  app.get("/stream", requireAuth, handlerStream);
  app.use(middlewareErrorHandler);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const headers = (name: Name) => ({ authorization: `Bearer ${tokens[name].raw}`, [CLIENT_VERSION_HEADER]: PRODUCT_VERSION });
  const send = async (name: Name, method: string, path: string, body: unknown, key?: string): Promise<Answer> => {
    const response = await fetch(origin + path, {
      method, body: JSON.stringify(body),
      headers: { ...headers(name), "content-type": "application/json", ...(key ? { "Idempotency-Key": key } : {}) },
    });
    return { status: response.status, body: await response.json() as Record<string, any> };
  };
  /** What everyone's open app is told while `work` runs. A message is written
   * before its request is answered, and the marker after `work` closes the list. */
  const messagesDuring = async (work: () => Promise<unknown>) => {
    const streams = await Promise.all(names.map(async (name) => {
      const stop = new AbortController();
      const response = await fetch(origin + "/stream", { headers: headers(name), signal: stop.signal });
      assert.equal(response.status, 200);
      return { name, stop, reader: response.body!.pipeThrough(new TextDecoderStream()).getReader() };
    }));
    await work();
    notifyCalendarMembers(names.map(id), "marker", {});
    const heard = {} as Record<Name, Message[]>;
    for (const { name, stop, reader } of streams) {
      let text = "";
      while (!text.includes('"marker"')) {
        const { done, value } = await reader.read();
        assert.equal(done, false);
        text += value;
      }
      stop.abort();
      heard[name] = [...text.matchAll(/^data: (.*)$/gm)].map(([, data]) => JSON.parse(data!) as Message).filter(({ type }) => type !== "marker");
    }
    return heard;
  };
  const time = { kind: "zoned", timeZone: "Europe/Prague", startLocal: "2026-09-01T09:00:00", endLocal: "2026-09-01T10:00:00" } as const;
  const newEvent = async (calendars: string[], extra: object = {}) => (await createEvent({
    id: randomUUID(), creatorID: id("owner"), organizer: id("owner"), originCalendarID: calendars[0], title: "Plan", color: "#112233",
    start: new Date("2026-09-01T09:00:00Z"), end: new Date("2026-09-01T10:00:00Z"), ...extra,
  }, calendars)).id;
  const saved = async (eventID: string) => [...(await getEventSnapshot(eventID))!.calendars].sort();
  const sorted = (ids: string[]) => [...ids].sort();
  /** No calendar outside the event's home is named to someone who is not in it. */
  const hides = (answer: unknown, hidden: string[], label: string) => {
    for (const calendarID of hidden) assert(!JSON.stringify(answer).includes(calendarID), `${label} names a hidden calendar: ${JSON.stringify(answer)}`);
  };

  const flag = config.api.eventTimeEditsEnabled;
  config.api.eventTimeEditsEnabled = true;
  try {
    // Messages and direct answers.
    const writes: [string, string[], object, (eventID: string) => [method: string, path: string, body: object], string[], Name?][] = [
      ["edit", all, {}, (eventID) => ["PATCH", "/events", { id: eventID, expectedRevision: 1, patch: { title: "New" } }], all],
      ["time edit", all, resolveEventTimeEdit(time), (eventID) => ["PUT", `/events/${eventID}/time`, { expectedRevision: 1, time: { ...time, endLocal: "2026-09-01T11:00:00" } }], all],
      ["link", all, {}, (eventID) => ["POST", `/events/${eventID}/link`, { calendarID: own, expectedRevision: 1 }], [...all, own]],
      ["unlink", all, {}, (eventID) => ["DELETE", "/events", { id: eventID, expectedRevision: 1, unlinkCalendarID: shared }], [home, secret]],
      ["delete", all, {}, (eventID) => ["DELETE", "/events", { id: eventID, expectedRevision: 1 }], []],
      ["delete from a copy", all, {}, (eventID) => ["DELETE", "/events", { id: eventID, expectedRevision: 1 }], [home, secret], "guest"],
    ];
    const seenBy = { author: [home, shared, own], owner: all, guest: [shared] };
    for (const [label, calendars, extra, request, left, writer = "author"] of writes) {
      const eventID = await newEvent(calendars, extra);
      const [method, path, body] = request(eventID), key = randomUUID();
      let answer!: Answer;
      const heard = await messagesDuring(async () => { answer = await send(writer, method, path, body, key); });
      assert.equal(answer.status, 200, `${label}: ${JSON.stringify(answer.body)}`);
      assert.deepEqual(await saved(eventID), sorted(left), label);
      for (const [when, { body: told }] of [["answer", answer], ["repeated answer", await send(writer, method, path, body, key)]] as const) {
        hides({ ...told, event: { ...told.event, originCalendarID: undefined } }, all.filter((calendarID) => !seenBy[writer].includes(calendarID)), `${label}, ${when}`);
        const expected = sorted(left.filter((calendarID) => seenBy[writer].includes(calendarID)));
        assert.deepEqual(sorted(told.calendars), expected, `${label}, ${when}`);
        if (told.event) assert.deepEqual(sorted(told.event.calendars), expected, `${label}, ${when}`);
      }
      for (const name of names) {
        assert.equal(heard[name].length, 1, `${label}: ${name} hears of it once`);
        const [{ payload }] = heard[name] as [Message];
        assert.equal(payload.id, eventID);
        const expected = sorted(left.filter((calendarID) => seenBy[name].includes(calendarID)));
        assert.deepEqual(sorted(payload.calendars), expected, `${label}, message to ${name}`);
        if (payload.event) assert.deepEqual(sorted(payload.event.calendars), expected, `${label}, message to ${name}`);
      }
    }

    // A series is split by two requests: the cut names the new part, then the
    // part is created with the calendars its author sees.
    const rule = "RRULE:FREQ=DAILY;COUNT=2";
    const split = async (name: Name, calendars: string[], sent: string[], extra: object = {}, knownCalendars?: string[]) => {
      const seriesID = await newEvent(calendars, { recurrence: "RRULE:FREQ=DAILY;COUNT=6" });
      const part = {
        id: randomUUID(), creatorID: id("owner"), title: "Part", color: "#112233", organizer: id("owner"), isCanceled: false, hasAttendees: false, isAllDay: false,
        start: "2026-09-03T09:00:00.000Z", end: "2026-09-03T10:00:00.000Z", recurrence: "RRULE:FREQ=DAILY;COUNT=4", calendars: sent, originCalendarID: sent[0], ...extra,
      };
      const update = { id: seriesID, expectedRevision: 1, patch: { recurrence: rule }, knownCalendars };
      const cut = await send(name, "PATCH", "/events", { ...update, scopeEdit: { updates: [update], creates: [part] } }, randomUUID());
      assert.equal(cut.status, 200, JSON.stringify(cut.body));
      hides(cut.body, [secret], "cut");
      return { seriesID, part };
    };
    const intents = (name: Name) => db.select().from(eventMutations).where(and(eq(eventMutations.actorID, id(name)), eq(eventMutations.fingerprint, "series-split")));

    const { part } = await split("author", all, [home, shared]);
    assert.equal((await intents("author")).length, 1);
    let created!: Answer;
    const heard = await messagesDuring(async () => { created = await send("author", "POST", "/events", part); });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.deepEqual(await saved(part.id), sorted(all), "the new part stays in the calendar its author cannot see");
    assert.deepEqual(sorted(created.body.calendars), sorted([home, shared]));
    hides(created.body, [secret], "create");
    assert.deepEqual([heard.author, heard.guest, heard.owner].map(([message]) => sorted(message!.payload.calendars)), [sorted([home, shared]), [shared], sorted(all)]);
    assert.equal((await intents("author")).length, 0, "the cut serves one create");
    const again = await send("author", "POST", "/events", part);
    assert.equal(again.status, 202, JSON.stringify(again.body));
    assert.equal(again.body.replayed, true);
    hides(again.body, [secret], "repeated create");
    assert.deepEqual(await saved(part.id), sorted(all));

    // The author left Shared out of the part, and that is kept.
    const narrowed = await split("author", all, [home]);
    assert.equal((await send("author", "POST", "/events", narrowed.part)).status, 201);
    assert.deepEqual(await saved(narrowed.part.id), sorted([home, secret]));

    // Unless the author's client had not loaded Shared and could not offer it.
    const unloaded = await split("author", all, [home], {}, [home]);
    const made = await send("author", "POST", "/events", unloaded.part);
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.deepEqual(await saved(unloaded.part.id), sorted(all));
    hides(made.body, [secret], "create with an unloaded calendar");
    const remade = await send("author", "POST", "/events", unloaded.part);
    assert.deepEqual([remade.status, remade.body.replayed], [202, true], JSON.stringify(remade.body));
    hides(remade.body, [secret], "repeated create with an unloaded calendar");

    // An edit takes an event out only of the calendars its client had loaded.
    const edits: [string, string[] | undefined, string[], string[]][] = [
      ["an older client", undefined, [home], [home, secret]],
      ["everything loaded", [home, shared, own], [home], [home, secret]],
      ["Own not loaded", [home, shared], [home], [home, own, secret]],
      ["Own not loaded, nothing removed", [home, shared], [home, shared], [home, own, secret, shared]],
      ["home not loaded", [shared, own], [own], [home, own, secret]],
      ["a hidden calendar claimed", [home, shared, own, secret], [home], [home, secret]],
    ];
    for (const [label, knownCalendars, calendars, left] of edits) {
      const eventID = await newEvent([...all, own]);
      const body = { id: eventID, expectedRevision: 1, patch: { calendars }, knownCalendars }, key = randomUUID();
      for (const answer of [await send("author", "PATCH", "/events", body, key), await send("author", "PATCH", "/events", body, key)]) {
        assert.equal(answer.status, 200, `${label}: ${JSON.stringify(answer.body)}`);
        assert.deepEqual(sorted(answer.body.calendars), sorted(left.filter((calendarID) => calendarID !== secret)), label);
        hides(answer.body, [secret], label);
      }
      assert.deepEqual(await saved(eventID), sorted(left), label);
    }

    // What counts is the series at the time of the create, not of the cut.
    const left = await split("author", all, [home, shared]);
    assert.equal((await send("owner", "DELETE", "/events", { id: left.seriesID, expectedRevision: 2, unlinkCalendarID: secret })).status, 200);
    assert.equal((await send("author", "POST", "/events", left.part)).status, 201);
    assert.deepEqual(await saved(left.part.id), sorted([home, shared]));
    const joined = await split("author", all, [home, shared]);
    await db.insert(calendarMembers).values({ calendarID: secret, userID: id("author"), role: "viewer" });
    assert.equal((await send("author", "POST", "/events", joined.part)).status, 201);
    assert.deepEqual(await saved(joined.part.id), sorted([home, shared]), "a calendar they see now is theirs to choose");
    await db.delete(calendarMembers).where(and(eq(calendarMembers.calendarID, secret), eq(calendarMembers.userID, id("author"))));

    // It is of use only to its author, only for the same home, and only while
    // they may still edit it.
    const foreign = await split("author", all, [home, shared]);
    assert.equal((await send("guest", "POST", "/events", { ...foreign.part, calendars: [shared], originCalendarID: shared })).status, 201);
    assert.deepEqual(await saved(foreign.part.id), [shared]);
    const moved = await split("author", all, [own]);
    assert.equal((await send("author", "POST", "/events", moved.part)).status, 201);
    assert.deepEqual(await saved(moved.part.id), [own]);
    const demoted = await split("author", all, [home, shared]);
    const grant = and(eq(calendarMembers.calendarID, home), eq(calendarMembers.userID, id("author")));
    await db.update(calendarMembers).set({ role: "viewer" }).where(grant);
    assert.equal((await send("author", "POST", "/events", demoted.part)).status, 403);
    assert.equal(await getEventSnapshot(demoted.part.id), undefined);
    await db.update(calendarMembers).set({ role: "editor" }).where(grant);

    // The stored cut is no answered request: its ID is free as a key.
    const keyed = await split("author", all, [home, shared]);
    const other = await newEvent([home]);
    assert.equal((await send("author", "PATCH", "/events", { id: other, expectedRevision: 1, patch: { title: "Keyed" } }, keyed.part.id)).status, 200);
    assert.equal((await send("author", "POST", "/events", keyed.part)).status, 201);
    assert.deepEqual(await saved(keyed.part.id), sorted(all));

    // A cut taken back and made again names the same part.
    const repeated = await split("author", all, [home, shared]);
    const back = { id: repeated.seriesID, expectedRevision: 2, patch: { recurrence: "RRULE:FREQ=DAILY;COUNT=6" } };
    assert.equal((await send("author", "PATCH", "/events", back)).status, 200);
    const update = { id: repeated.seriesID, expectedRevision: 3, patch: { recurrence: rule } };
    assert.equal((await send("author", "PATCH", "/events", { ...update, scopeEdit: { updates: [update], creates: [repeated.part] } })).status, 200);
    assert.equal((await send("author", "POST", "/events", repeated.part)).status, 201);
    assert.deepEqual(await saved(repeated.part.id), sorted(all));
  } finally {
    config.api.eventTimeEditsEnabled = flag;
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await db.delete(user).where(inArray(user.id, names.map(id)));
  }
  console.log("Nobody is told of a calendar they are not in, and a split keeps the new part in it: OK");
}
main().finally(() => db.$client.end());
