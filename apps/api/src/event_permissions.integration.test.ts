import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import type { Request, Response } from "express";
import { eq } from "drizzle-orm";
import { eventEditable, eventRemovable } from "@musubi/calendar";
import { account, calendarEvents, calendarMembers, caldavAccounts, calendars, db, events, externalCalendars, getUserExternalCalendars, user } from "@musubi/db";
import { CalendarSchema, EventSchema, EventWriteError } from "@musubi/types";
import { eventAccessRowName, eventAccessRows, type EventAccessRow } from "../../../packages/calendar/src/event-access.fixture";
import { assertEventContentAccess, hasEventCalendarAccess } from "./event_permissions";
import { handlerGetCalendars } from "./handlers/calendars";
import { handlerRemoveEvent } from "./handlers/events";
import { handlerStream } from "./handlers/stream";
import type { CalendarAdapter } from "./sync/adapter";
import { caldavAdapter } from "./sync/adapters/caldav";
import { googleAdapter } from "./sync/adapters/google";
import { microsoftAdapter } from "./sync/adapters/microsoft";
import { encryptSecret } from "./sync/crypto";
import { syncProvider } from "./sync/engine";

type Provider = NonNullable<EventAccessRow["account"]>["provider"];
const READ_AGAIN = 'data: {"type":"external_sync","payload":{}}\n\n';

async function person(name: string) {
  const id = `event-access-${name}-${randomUUID()}`;
  await db.insert(user).values({ id, name, email: `${id}@example.test` });
  return id;
}

async function connect(userID: string, provider: Provider) {
  const accountID = randomUUID();
  if (provider === "caldav") {
    await db.insert(caldavAccounts).values({ id: accountID, userID, serverUrl: "http://127.0.0.1:1/", username: "fixture", encryptedPassword: encryptSecret("fixture") });
  } else {
    await db.insert(account).values({
      id: randomUUID(), userId: userID, providerId: provider, accountId: accountID,
      scope: provider === "google" ? "https://www.googleapis.com/auth/calendar.events" : "Calendars.ReadWrite",
      accessToken: "fixture", refreshToken: "fixture", accessTokenExpiresAt: new Date(Date.now() + 3600_000),
    });
  }
  return accountID;
}

/** What the clients read: the real answer, through JSON and the client's schema. */
async function calendarsSeenBy(userID: string) {
  let body: unknown;
  const response = { status() { return response; }, json(value: unknown) { body = JSON.parse(JSON.stringify(value)); } };
  await handlerGetCalendars({ user: { id: userID } } as unknown as Request, response as unknown as Response);
  return CalendarSchema.array().parse(body);
}

async function addEvent(creatorID: string, originCalendarID: string | null, calendarIDs: string[]) {
  const id = randomUUID();
  const [row] = await db.insert(events).values({
    id, creatorID, originCalendarID, title: "Event", color: "#B3A48A", organizer: "",
    start: new Date("2026-01-01T10:00:00Z"), end: new Date("2026-01-01T11:00:00Z"),
  }).returning();
  await db.insert(calendarEvents).values(calendarIDs.map(calendarID => ({ calendarID, eventID: id })));
  return EventSchema.parse({ ...row, calendars: calendarIDs });
}

async function serverEdits(userID: string, eventID: string) {
  try { await assertEventContentAccess(userID, eventID); return true; }
  catch (error) { if (error instanceof EventWriteError) return false; throw error; }
}

async function verifyRow(row: EventAccessRow) {
  const name = eventAccessRowName(row);
  const me = await person("me"), other = await person("other");
  try {
    const owner = row.account?.owner === "me" ? me : other;
    const [here, elsewhere] = await db.insert(calendars).values([
      { creatorID: owner, name: "Here", color: "#B3A48A" }, { creatorID: other, name: "Elsewhere", color: "#B3A48A" },
    ]).returning();
    assert.ok(here && elsewhere);
    await db.insert(calendarMembers).values({ userID: me, calendarID: here.id, role: row.role });
    if (row.account) {
      const { provider, connected } = row.account;
      await db.insert(externalCalendars).values({
        provider, userID: owner, accountID: connected ? await connect(owner, provider) : randomUUID(),
        accountLabel: "Fixture", calendarID: here.id, externalCalendarID: randomUUID(), supportsEvents: true, supportsTasks: false,
      });
    }
    const seen = await calendarsSeenBy(me);
    const inHere = await addEvent(other, here.id, [here.id]);
    const cases = [
      ["home here", inHere, "here"],
      ["no home", await addEvent(other, null, [here.id]), "none"],
      ["home elsewhere", await addEvent(other, elsewhere.id, [elsewhere.id, here.id]), "elsewhere"],
    ] as const;
    for (const [label, event, home] of cases) {
      assert.equal(await serverEdits(me, event.id), row.server.edit[home], `server: ${name}, ${label}`);
      assert.equal(eventEditable(event, seen, me), row.client.edit[home], `client: ${name}, ${label}`);
    }
    const own = await addEvent(me, null, [here.id]);
    assert.equal(await serverEdits(me, own.id), row.server.editOwnWithoutHome, `server: ${name}, own event without a home`);
    assert.equal(eventEditable(own, seen, me), row.client.editOwnWithoutHome, `client: ${name}, own event without a home`);
    assert.equal(await hasEventCalendarAccess(me, here.id), row.server.remove, `server: ${name}, remove`);
    assert.equal(eventRemovable(inHere, seen), row.client.remove, `client: ${name}, remove`);
  } finally {
    await db.delete(user).where(eq(user.id, me));
    await db.delete(user).where(eq(user.id, other));
  }
}

/** One editable calendar is enough to remove an event, and only from there; readable ones keep it. */
async function verifyMixedRemoval() {
  const me = await person("mixed"), other = await person("other");
  try {
    const [readable, second, editable] = await db.insert(calendars).values(
      ["Readable", "Second", "Editable"].map(name => ({ creatorID: other, name, color: "#B3A48A" })),
    ).returning();
    assert.ok(readable && second && editable);
    await db.insert(calendarMembers).values([readable, second, editable].map(({ id }) => ({ userID: me, calendarID: id, role: id === editable.id ? "editor" as const : "viewer" as const })));
    const seen = await calendarsSeenBy(me);
    const remove = async (event: { id: string; revision?: number }) => {
      let body: any;
      const response = { locals: {}, status() { return response; }, setHeader() {}, json(value: unknown) { body = value; return response; } };
      const request = { user: { id: me }, headers: {}, get() { return undefined; }, header() { return undefined; }, body: { id: event.id, expectedRevision: event.revision } };
      await handlerRemoveEvent(request as unknown as Request, response as unknown as Response);
      return body;
    };
    const mixed = await addEvent(other, readable.id, [readable.id, editable.id]);
    assert.equal(eventRemovable(mixed, seen), true, "client: remove from a mixed event");
    const removed = await remove(mixed);
    assert.equal(removed.removed, false);
    assert.deepEqual(removed.calendars, [readable.id], "server: the readable calendar keeps the event");
    const readOnly = await addEvent(other, readable.id, [readable.id, second.id]);
    assert.equal(eventRemovable(readOnly, seen), false, "client: remove from readable calendars");
    await assert.rejects(remove(readOnly), EventWriteError, "server: remove from readable calendars");
  } finally {
    await db.delete(user).where(eq(user.id, me));
    await db.delete(user).where(eq(user.id, other));
  }
}

const adapters: Record<Provider, CalendarAdapter> = { google: googleAdapter, microsoft: microsoftAdapter, caldav: caldavAdapter };

/** Rights raised at the provider reach the clients with the next discovery, on the same sign-in. */
async function verifyRaisedRights(provider: Provider) {
  const me = await person("raised");
  const emitted: string[] = [];
  const response = Object.assign(new EventEmitter(), { destroyed: false, writableEnded: false, setHeader() {}, flushHeaders() {}, write(value: string) { emitted.push(value); return true; }, end() { response.writableEnded = true; } });
  const request = Object.assign(new EventEmitter(), { aborted: false, user: { id: me, isExternal: true } });
  let writable = false, serial = 0;
  const adapter: CalendarAdapter = {
    ...adapters[provider],
    async listCalendars() {
      return { calendars: [{
        externalId: "http://127.0.0.1:1/calendar/", name: "Fixture", color: "#B3A48A", supportsEvents: true, supportsTasks: false, readOnly: !writable,
        ...(provider === "google" ? { googleAccessRole: writable ? "writer" as const : "reader" as const }
          : provider === "microsoft" ? { microsoftAccess: { canEdit: writable, canViewPrivateItems: true } }
          : { caldavAccess: { read: true, readFreeBusy: true } }),
      }], taskListsComplete: true };
    },
    async fetchChanges() {
      const day = 24 * 3600_000;
      return {
        changes: [], reset: true, nextCursor: `cursor-${++serial}`,
        ...(provider === "microsoft" ? { coverage: { kind: "window" as const, fromInclusive: new Date(Date.now() - day).toISOString(), untilExclusive: new Date(Date.now() + day).toISOString(), complete: true } } : {}),
      };
    },
  };
  try {
    const accountID = await connect(me, provider);
    const sync = () => syncProvider(adapter, me, { id: accountID, label: "Fixture" });
    await sync();
    const [link] = await getUserExternalCalendars(provider, me, accountID);
    assert.ok(link);
    const readable = await calendarsSeenBy(me);
    const event = EventSchema.parse({ id: randomUUID(), creatorID: me, title: "Event", color: "#B3A48A", start: new Date(), end: new Date(), isAllDay: false, organizer: "", isCanceled: false, calendars: [link.calendarID], originCalendarID: link.calendarID });
    assert.equal(eventEditable(event, readable, me), false, `${provider}: a calendar reported as read-only is read-only`);

    await handlerStream(request as unknown as Request, response as unknown as Response);
    emitted.length = 0;
    writable = true;
    await sync();
    assert.ok(emitted.includes(READ_AGAIN), `${provider}: open clients are told to read again`);
    assert.equal(eventEditable(event, await calendarsSeenBy(me), me), true, `${provider}: raised rights make it editable`);
    assert.equal(await hasEventCalendarAccess(me, link.calendarID), true);
  } finally {
    request.emit("close"); response.emit("close");
    await db.delete(user).where(eq(user.id, me));
  }
}

async function main() {
  assert.equal(process.env.ENVIRONMENT, "test", "Use a disposable PostgreSQL database.");
  for (const row of eventAccessRows) await verifyRow(row);
  await verifyMixedRemoval();
  for (const provider of ["google", "microsoft", "caldav"] as const) await verifyRaisedRights(provider);
  console.log(`Event access: ${eventAccessRows.length} rows against the server rule, removal from mixed calendars, rights raised at three providers: OK`);
}
main().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
