import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import express from "express";
import { inArray } from "drizzle-orm";
import { resolveEventTimeEdit } from "@musubi/calendar";
import { config } from "@musubi/config";
import { calendarMembers, createCalendar, createEvent, db, getEventSnapshot, replaceMemberToken, user } from "@musubi/db";
import { CLIENT_VERSION_HEADER, PRODUCT_VERSION } from "@musubi/types";
import { issueMemberToken } from "../federation_tokens";
import { middlewareErrorHandler } from "../middleware/error_handler";
import { requireAuth } from "../middleware/require_auth";
import { handlerEditEventTime, handlerForkEvent, handlerLinkEvent, handlerRemoveEvent, handlerUpdateEvent } from "./events";
import { handlerStream, notifyCalendarMembers } from "./stream";

type Name = "author" | "owner" | "guest";
type Answer = { status: number; body: Record<string, any> };
type Message = { type: string; payload: Record<string, any> };

/** One event in Home, Shared and Secret. The author sees Home and Shared, the
 * guest only Shared, the owner all three. Nobody is told of a calendar they are
 * not in. */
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
    const writes: [string, string[], object, (eventID: string) => [method: string, path: string, body: object], string[]][] = [
      ["edit", all, {}, (eventID) => ["PATCH", "/events", { id: eventID, expectedRevision: 1, patch: { title: "New" } }], all],
      ["time edit", all, resolveEventTimeEdit(time), (eventID) => ["PUT", `/events/${eventID}/time`, { expectedRevision: 1, time: { ...time, endLocal: "2026-09-01T11:00:00" } }], all],
      ["link", all, {}, (eventID) => ["POST", `/events/${eventID}/link`, { calendarID: own, expectedRevision: 1 }], [...all, own]],
      ["unlink", all, {}, (eventID) => ["DELETE", "/events", { id: eventID, expectedRevision: 1, unlinkCalendarID: shared }], [home, secret]],
      ["delete", all, {}, (eventID) => ["DELETE", "/events", { id: eventID, expectedRevision: 1 }], []],
    ];
    const seenBy = { author: [home, shared, own], owner: all, guest: [shared] };
    for (const [label, calendars, extra, request, left] of writes) {
      const eventID = await newEvent(calendars, extra);
      const [method, path, body] = request(eventID), key = randomUUID();
      let answer!: Answer;
      const heard = await messagesDuring(async () => { answer = await send("author", method, path, body, key); });
      assert.equal(answer.status, 200, `${label}: ${JSON.stringify(answer.body)}`);
      assert.deepEqual(await saved(eventID), sorted(left), label);
      for (const [when, { body: told }] of [["answer", answer], ["repeated answer", await send("author", method, path, body, key)]] as const) {
        hides(told, [secret], `${label}, ${when}`);
        const expected = sorted(left.filter((calendarID) => seenBy.author.includes(calendarID)));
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
  } finally {
    config.api.eventTimeEditsEnabled = flag;
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await db.delete(user).where(inArray(user.id, names.map(id)));
  }
  console.log("Nobody is told of a calendar they are not in: OK");
}
main().finally(() => db.$client.end());
