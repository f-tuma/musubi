import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { and, eq, inArray } from "drizzle-orm";
import {
  account, CALENDAR_SCOPE, commitEventDeliveryResolution, createEvent, db, EventDeliveryResolutionError, eventOutbox, events, externalCalendars, externalEvents,
  importExternalCalendar, saveCaldavAccount, user,
} from "@musubi/db";
import { EventSchema } from "@musubi/types";
import { encryptSecret } from "./crypto";
import { getAdapter } from "./engine";
import { caldavEventCreateIdentity, googleEventCreateID } from "./event_create_identity";
import { deliverEventOutbox } from "./event_delivery";
import { prepareEventDeliveryResolution } from "./event_resolution";

type Provider = "google" | "caldav" | "microsoft";
type Action = "create" | "update" | "delete";
type Held = { etag: string; title: string; native: any };
const START = "2027-04-02T07:00:00", END = "2027-04-02T08:00:00";
const PRIVILEGES = ["read", "write-content", "bind", "unbind"].map(name => `<d:privilege><d:${name}/></d:privilege>`).join("");
const dav = (uid: string, title: string) => ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Fixture//EN", "BEGIN:VEVENT", `UID:${uid}`, "DTSTAMP:20270101T000000Z", "DTSTART:20270402T070000Z", "DTEND:20270402T080000Z", `SUMMARY:${title}`, "END:VEVENT", "END:VCALENDAR", ""].join("\r\n");

async function main() {
  assert.equal(process.env.ENVIRONMENT, "test", "Use a disposable test database");
  /** What the calendar holds, by the address of the event. */
  const held = new Map<string, Held>(), realFetch = globalThis.fetch, owners: string[] = [];
  /** `lost`: the account can no longer see the calendar, so everything about it is a 404. `blink`: the next read of an event is a 404, then the calendar is back. */
  let access: "open" | "lost" | "blink" = "open", version = 0;
  const tag = () => `W/"${++version}"`, strong = () => `"${++version}"`;
  const server = createServer(async (req, res) => {
    let body = ""; for await (const chunk of req) body += chunk;
    const path = decodeURIComponent(new URL(req.url!, "http://fixture.test").pathname), isDav = path.startsWith("/dav/");
    const json = (value: unknown, status = 200) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
    const missing = () => json({ error: { code: path.startsWith("/v1.0/") ? "ErrorItemNotFound" : 404 } }, 404);
    if (path === "/v1.0/me") return json({ id: "graph-user", mail: "owner@example.test", userPrincipalName: "owner@example.test" });
    if (access === "lost") return missing();
    if (path === "/v1.0/me/calendars/native") return json({ id: "native", canEdit: true, canViewPrivateItems: true, owner: { address: "owner@example.test" } });
    if (path.includes("/calendarList/")) return json({ id: "native", accessRole: "owner" });
    if (req.method === "PROPFIND") {
      res.writeHead(207, { "content-type": "application/xml" });
      return void res.end(`<d:multistatus xmlns:d="DAV:"><d:response><d:href>${path}</d:href><d:propstat><d:prop><d:current-user-privilege-set>${PRIVILEGES}</d:current-user-privilege-set></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`);
    }
    const item = held.get(path);
    if (req.method === "GET") {
      if (access === "blink") { access = "open"; return missing(); }
      if (!item) return missing();
      if (!isDav) return json(item.native);
      res.writeHead(200, { "content-type": "text/calendar", etag: item.etag }); return void res.end(item.native);
    }
    const isNew = req.method === "POST" || req.headers["if-none-match"] === "*";
    if (isNew ? item : req.headers["if-match"] !== item?.etag) return json({}, 412);
    if (req.method === "DELETE") { held.delete(path); res.writeHead(204); return void res.end(); }
    if (isDav) {
      const etag = strong(); held.set(path, { etag, title: /SUMMARY:(.*)\r/.exec(body)![1]!, native: body });
      res.writeHead(isNew ? 201 : 204, { etag }); return void res.end();
    }
    const input = JSON.parse(body), graph = path.startsWith("/v1.0/"), id = item?.native.id ?? input.id ?? randomUUID(), etag = graph ? tag() : strong();
    const native = { organizer: { self: true }, ...item?.native, ...input, id, ...(graph ? { "@odata.etag": etag } : { etag }) };
    held.set(isNew ? `${path}/${id}` : path, { etag, title: native.summary ?? native.subject, native }); json(native, isNew && graph ? 201 : 200);
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  globalThis.fetch = (input, init) => {
    const url = new URL(String(input)); if (url.origin === origin) return realFetch(input, init);
    assert.ok(["https://www.googleapis.com", "https://graph.microsoft.com"].includes(url.origin), `Unexpected request to ${url.origin}`);
    return realFetch(origin + url.pathname + url.search, init).then(response => Object.defineProperty(response, "url", { value: url.href }));
  };

  /** A change the calendar refused: an edit or a delete that met another version, or a new event that never got there. */
  async function refused(provider: Provider, action: Action) {
    access = "open"; held.clear();
    const owner = `resolution-absence-${randomUUID()}`, id = randomUUID(), eventID = randomUUID(); owners.push(owner);
    await db.insert(user).values({ id: owner, name: "Owner", email: `${owner}@example.test` });
    let accountID = owner, externalId = "native";
    if (provider === "caldav") { accountID = (await saveCaldavAccount(owner, `${origin}/dav/`, "fixture", encryptSecret("fixture"))).id; externalId = `${origin}/dav/native/`; }
    else await db.insert(account).values({ id: randomUUID(), userId: owner, providerId: provider, accountId: owner, scope: CALENDAR_SCOPE[provider], accessToken: "fixture", refreshToken: "fixture", accessTokenExpiresAt: new Date(Date.now() + 3_600_000) });
    const calendar = await importExternalCalendar(provider, owner, accountID, "Fixture", { externalId, name: "Fixture", color: "#112233", supportsEvents: true });
    const [link] = await db.select().from(externalCalendars).where(eq(externalCalendars.calendarID, calendar.id));
    const event = EventSchema.parse({ id: eventID, creatorID: owner, organizer: "", title: "Mine", color: "#112233", calendars: [calendar.id], originCalendarID: calendar.id, start: `${START}Z`, end: `${END}Z`, isAllDay: false, isCanceled: false });
    const address = action !== "create" ? provider === "caldav" ? `${externalId}family.ics` : "family" : provider === "caldav" ? caldavEventCreateIdentity(externalId, { operationID: id }).url : googleEventCreateID({ operationID: id });
    const path = { google: `/calendar/v3/calendars/native/events/${address}`, microsoft: `/v1.0/me/calendars/native/events/${address}`, caldav: address.slice(origin.length) }[provider];
    if (action !== "create") {
      const etag = provider === "microsoft" ? tag() : strong(), title = "Theirs";
      held.set(path, { etag, title, native: provider === "caldav" ? dav("family", title)
        : provider === "google" ? { id: address, etag, summary: title, iCalUID: "family", organizer: { self: true }, start: { dateTime: `${START}Z` }, end: { dateTime: `${END}Z` } }
        : { id: address, "@odata.etag": etag, iCalUId: "family", type: "singleInstance", subject: title, body: { contentType: "text", content: "" }, location: { displayName: "" }, organizer: { emailAddress: { address: "owner@example.test" } }, isOrganizer: true, isCancelled: false, isDraft: false, isOnlineMeeting: false, onlineMeeting: null, onlineMeetingUrl: null, attendees: [],
          isAllDay: false, originalStartTimeZone: "UTC", originalEndTimeZone: "UTC", start: { dateTime: START, timeZone: "UTC" }, end: { dateTime: END, timeZone: "UTC" }, recurrence: null, isReminderOn: false, reminderMinutesBeforeStart: 0, showAs: "busy", sensitivity: "normal", responseStatus: { response: "organizer" } } });
    }
    const accepted = provider === "microsoft" ? 'W/"accepted"' : '"accepted"', ref = action === "create" ? { externalEventID: null, expectedEtag: null } : { externalEventID: address, expectedEtag: accepted, icalUid: "family" };
    await createEvent(event, event.calendars, [{ id, actorID: owner, mutationID: randomUUID(), position: 0, eventID, calendarID: calendar.id, externalCalendarLinkID: link!.id, userID: owner, provider, accountID, externalCalendarID: externalId, ...ref, action, payload: { event, patch: { title: "Mine" }, createIdentityVersion: 1 } }]);
    await db.update(eventOutbox).set({ status: action === "create" ? "blocked" : "conflict", errorCode: "provider-conflict" }).where(eq(eventOutbox.id, id));
    if (action !== "create") await db.insert(externalEvents).values({ provider, eventID, calendarID: calendar.id, externalCalendarID: externalId, externalEventID: address, etag: accepted, icalUid: "family" });
    if (action === "delete") await db.update(events).set({ deletedAt: new Date() }).where(eq(events.id, eventID));
    const rows = () => db.select().from(eventOutbox).where(eq(eventOutbox.eventID, eventID));
    const saved = async () => [await rows(), await db.select().from(externalEvents).where(eq(externalEvents.eventID, eventID))];
    const titles = () => [...held.values()].map(value => value.title).sort();
    /** The two requests of the dialog, each reading the calendar with this access, and one delivery with this access. */
    const resolve = async (seen: typeof access, delivered: typeof access = "open") => {
      access = seen; const { preview } = await prepareEventDeliveryResolution(owner, eventID, id); assert.ok(preview.canResolve, `${preview.reason}`);
      access = seen; const { proof, preview: again } = await prepareEventDeliveryResolution(owner, eventID, id); assert.ok(again.canResolve);
      const next = await commitEventDeliveryResolution(owner, proof, { mutationId: randomUUID(), expectedLocalRevision: preview.localRevision, expectedLatestOperationId: preview.latestOperationId, expectedRemoteExists: preview.remote !== null, expectedRemoteEtag: preview.remoteEtag });
      access = delivered; await deliverEventOutbox(next, getAdapter);
      return (await rows()).find(row => row.id === next)!;
    };
    return { path, saved, titles, resolve };
  }

  try {
    for (const provider of ["google", "caldav", "microsoft"] as const) for (const action of ["update", "delete"] as const) {
      const f = await refused(provider, action), before = await f.saved();
      // A calendar that does not answer is no deletion: no second copy is offered, and no delete is settled.
      for (const seen of ["lost", "blink"] as const) {
        await assert.rejects(f.resolve(seen), (error: unknown) => error instanceof EventDeliveryResolutionError && error.code === "delivery-resolution-unavailable", `${provider} ${action} ${seen}`);
        assert.deepEqual([await f.saved(), f.titles()], [before, ["Theirs"]], `${provider} ${action} ${seen}`);
      }
      const row = await f.resolve("open"); assert.deepEqual([row.action, row.status, f.titles()], [action, "completed", action === "update" ? ["Mine"] : []], provider);
    }
    // The event is gone and the calendar says so: an edit creates it once more, a delete has nothing left to do.
    for (const provider of ["google", "caldav", "microsoft"] as const) for (const action of ["update", "delete"] as const) {
      const f = await refused(provider, action); held.delete(f.path);
      const row = await f.resolve("open"); assert.deepEqual([row.action, row.status, f.titles()], [action === "update" ? "create" : "delete", "completed", action === "update" ? ["Mine"] : []], provider);
    }
    // Access lost between the choice and its delivery: the delete stays open while the calendar holds the event.
    for (const [provider, status] of [["google", "blocked"], ["caldav", "conflict"], ["microsoft", "unconfirmed"]] as const) for (const delivered of ["lost", "blink"] as const) {
      const f = await refused(provider, "delete"), row = await f.resolve("open", delivered);
      assert.deepEqual([row.status, f.titles()], [delivered === "lost" ? status : "conflict", ["Theirs"]], `${provider} ${delivered}`);
    }
    // A new event the calendar never got.
    for (const provider of ["google", "caldav"] as const) {
      const f = await refused(provider, "create"), before = await f.saved();
      await assert.rejects(f.resolve("lost"), EventDeliveryResolutionError); assert.deepEqual([await f.saved(), f.titles()], [before, []]);
      const row = await f.resolve("open"); assert.deepEqual([row.action, row.status, f.titles()], ["create", "completed", ["Mine"]], provider);
    }
    // An occurrence Google holds as cancelled is gone, although its series still lists it.
    {
      const f = await refused("google", "delete"), item = held.get(f.path)!, series = "/calendar/v3/calendars/native/events/series";
      held.set(series, { ...item, native: { ...item.native, id: "series", recurrence: ["RRULE:FREQ=DAILY;COUNT=3"] } });
      Object.assign(item.native, { status: "cancelled", recurringEventId: "series", originalStartTime: item.native.start });
      assert.equal((await f.resolve("open")).status, "completed");
    }
  } finally {
    globalThis.fetch = realFetch; server.closeAllConnections(); server.close();
    if (owners.length) await db.delete(user).where(inArray(user.id, owners));
    await db.$client.end();
  }
  console.log("Resolving a conflict in a calendar that does not answer: OK");
}

main().catch(error => { console.error(error); process.exitCode = 1; });
