import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import type { Event, Task } from "@musubi/types";
// Test support shared with the reference conformance; pg is the only port it uses.
import { dropIdleDatabase } from "../../../sync-reference/conformance/sessions.mjs";

const CALENDAR = "team@example.test", LIST = "list";
type Text = { title: string; description: string; location: string };
const text = (name: string): Text => ({ title: `${name} title`, description: `${name} notes`, location: `${name} place` });

/** Google as the adapter sees it: one calendar, one task list and the token
 * endpoint. `writes` holds every body sent. */
function fakeGoogle() {
  const resources = new Map<string, Record<string, unknown>>(), writes: { method: string; path: string; body: Record<string, unknown> }[] = [];
  const google = { resources, writes, revoked: false }; let version = 0;
  const events = `/calendar/v3/calendars/${encodeURIComponent(CALENDAR)}/events`, tasks = `/tasks/v1/lists/${LIST}/tasks`;
  const answer = async (url: URL, init?: RequestInit): Promise<Response> => {
    const json = (value: unknown, status = 200) => Response.json(value, { status }), method = init?.method ?? "GET";
    if (url.href === "https://oauth2.googleapis.com/token") return google.revoked ? json({ error: "invalid_grant" }, 400) : json({ access_token: "refreshed", expires_in: 3600 });
    assert.ok(["https://www.googleapis.com", "https://tasks.googleapis.com"].includes(url.origin), `Unexpected request to ${url.origin}`);
    assert.equal(google.revoked, false, "no request without access");
    if (method === "GET" && url.pathname.includes("/calendarList/")) return json({ id: CALENDAR, accessRole: "owner" });
    if (method === "GET" && url.pathname === `/tasks/v1/users/@me/lists/${LIST}`) return json({ id: LIST });
    if (method === "GET") { const found = resources.get(url.pathname); return found ? json(found) : json({}, 404); }
    const body = JSON.parse(String(init!.body)) as Record<string, unknown>, etag = `"v${++version}"`;
    writes.push({ method, path: url.pathname, body });
    if (method === "POST") {
      assert.ok(url.pathname === events || url.pathname === tasks);
      const id = String(body.id ?? `task-${version}`), created = { ...body, id, etag, ...(url.pathname === events ? { status: "confirmed", organizer: { self: true }, attendees: [] } : {}) };
      resources.set(`${url.pathname}/${id}`, created); return json(created, url.pathname === events ? 201 : 200);
    }
    const before = resources.get(url.pathname); assert.ok(before && method === "PATCH", `${method} of a known resource`);
    assert.equal(new Headers(init!.headers).get("if-match"), before.etag);
    const after = { ...before, ...body, etag }; resources.set(url.pathname, after); return json(after);
  };
  return Object.assign(google, { fetch: (async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    return Object.defineProperty(await answer(url, init), "url", { value: url.href });
  }) as typeof fetch });
}

// The cleanup reads every row of its tables, so it gets a database of its own.
async function main() {
  assert.equal(process.env.ENVIRONMENT, "test", "Use a disposable test database");
  const adminUrl = process.env.DATABASE_URL; assert(adminUrl, "Explicit disposable PostgreSQL URL required");
  const databaseName = `reconnect_${randomUUID().replace(/-/g, "")}`, databaseUrl = new URL(adminUrl); databaseUrl.pathname = `/${databaseName}`;
  const admin = new Pool({ connectionString: adminUrl, max: 1 }), originalFetch = globalThis.fetch;
  let created = false, closeDb: (() => Promise<void>) | undefined;
  try {
    await admin.query(`CREATE DATABASE "${databaseName}"`); created = true;
    process.env.DATABASE_URL = databaseUrl.href;
    const { account, createCalendar, createEvent, createTask, db, eventOutbox, getEvent, getTaskSnapshot, importExternalCalendar, linkTask, markOAuthAccountActive, patchEventAndCalendarLinks,
      removeExternalAccountData, requestEventDeliveryRetry, taskOutbox, taskOutboxSnapshot, updateOAuthTokens, updateTask, user } = await import("@musubi/db");
    closeDb = () => db.$client.end();
    const { config } = await import("@musubi/config");
    const { EventSchema } = await import("@musubi/types");
    const { cleanupExpired } = await import("../cleanup");
    const { deliverEventOutbox } = await import("./event_delivery"), { deliverTaskOutbox } = await import("./task_delivery");
    const { getAdapter, prepareEventWrites, prepareTaskWrites } = await import("./engine");
    const { migrateDatabase } = await import("@musubi/db/migrate");
    await migrateDatabase();

    async function fixture() {
      const google = fakeGoogle(); globalThis.fetch = google.fetch;
      const owner = `reconnect-${randomUUID()}`, accountID = randomUUID();
      await db.insert(user).values({ id: owner, name: "Owner", email: `${owner}@example.test` });
      const tokens = () => ({ accessToken: "access", refreshToken: "refresh", accessTokenExpiresAt: new Date(Date.now() + 3_600_000) });
      const scope = "https://www.googleapis.com/auth/calendar.events,https://www.googleapis.com/auth/calendar.calendarlist.readonly,https://www.googleapis.com/auth/tasks";
      await db.insert(account).values({ id: randomUUID(), userId: owner, providerId: "google", accountId: accountID, scope, ...tokens() });
      const home = await createCalendar({ creatorID: owner, name: "Home", color: "#112233" });
      const connect = async () => {
        const add = (externalId: string, supportsTasks: boolean) => importExternalCalendar("google", owner, accountID, "Google", { externalId, name: externalId, color: "#112233", supportsEvents: !supportsTasks, supportsTasks });
        return { events: (await add(CALENDAR, false)).id, tasks: (await add(`musubi-google-task-list:${LIST}`, true)).id };
      };
      const durable = () => ({ actorID: owner, mutationID: randomUUID() });
      // Each change as its handler makes it; the result is the id of its row.
      const newEvent = async (content: Text) => {
        const event = EventSchema.parse({ id: randomUUID(), creatorID: owner, organizer: owner, ...content, color: "#112233", start: "2027-03-28T09:00:00Z", end: "2027-03-28T10:00:00Z",
          isAllDay: false, isCanceled: false, originCalendarID: home.id, calendars: [home.id] });
        await createEvent(event, event.calendars); return event.id;
      };
      const changeEvent = async (id: string, calendarID: string, change?: Text) => {
        const calendars = [home.id, calendarID], previous: Event = { ...await getEvent(id), calendars }, event = { ...previous, ...change };
        const prepared = await prepareEventWrites([{ event, calendarIDs: [calendarID], ...(change ? { action: "update", previous } : { action: "create" }) }], durable());
        assert.equal((await patchEventAndCalendarLinks(id, previous.revision!, change ?? { calendars }, false, prepared.outbox)).status, "saved");
        return prepared.outbox[0]!.id!;
      };
      const newTask = async (content: Text) => (await createTask({ id: randomUUID(), creatorID: owner, calendarID: home.id, title: content.title, description: content.description }, durable())).id;
      const changeTask = async (id: string, calendarID: string, change?: Text) => {
        const before = (await getTaskSnapshot(id))!, content = change && { title: change.title, description: change.description }, options = { ...durable(), expectedRevision: before.revision };
        const wire: Task = taskOutboxSnapshot({ ...before, ...content }, [home.id, calendarID]);
        const preparedDestinations = await prepareTaskWrites(wire, [{ calendarID, action: change ? "update" : "create" }]);
        assert.ok(await (content ? updateTask(id, content, { ...options, preparedDestinations }) : linkTask(id, calendarID, { ...options, preparedDestinations })));
        return (await rows()).find(row => row.mutationID === options.mutationID)!.id;
      };
      const rows = async () => [...await db.select().from(eventOutbox), ...await db.select().from(taskOutbox)].filter(row => row.userID === owner);
      const deliverEvent = (id: string) => deliverEventOutbox(id, getAdapter), deliverTask = (id: string) => deliverTaskOutbox(id, getAdapter);
      /** 31 days pass; what the hourly cleanup leaves is compared by the caller. */
      const monthLater = async () => {
        const at = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000);
        for (const table of [eventOutbox, taskOutbox]) await db.update(table).set({ createdAt: at, updatedAt: at, nextAttemptAt: at });
        const before = await rows(); await cleanupExpired(); return { before, after: await rows() };
      };
      const connected = await connect();
      // One of each is linked and its create waits; the other is in Google and its update waits.
      const ids = { eventCreate: await newEvent(text("A")), eventUpdate: await newEvent(text("B")), taskCreate: await newTask(text("C")), taskUpdate: await newTask(text("D")) };
      assert.equal((await deliverEvent(await changeEvent(ids.eventUpdate, connected.events)))?.status, "completed");
      assert.equal((await deliverTask(await changeTask(ids.taskUpdate, connected.tasks)))?.status, "completed");
      const waiting = { eventCreate: await changeEvent(ids.eventCreate, connected.events), eventUpdate: await changeEvent(ids.eventUpdate, connected.events, text("B2")),
        taskCreate: await changeTask(ids.taskCreate, connected.tasks), taskUpdate: await changeTask(ids.taskUpdate, connected.tasks, text("D2")) };
      google.writes.length = 0;
      return { google, owner, accountID, connected, ids, waiting, connect, changeEvent, changeTask, rows, deliverEvent, deliverTask, monthLater,
        restoreAccess: async () => { google.revoked = false; assert.ok(await updateOAuthTokens(owner, "google", accountID, { ...tokens(), scope })); await markOAuthAccountActive(owner, "google", accountID); },
        loseAccess: async () => { google.revoked = true; await updateOAuthTokens(owner, "google", accountID, { ...tokens(), accessTokenExpiresAt: new Date(0) }); } };
    }
    const sent = (google: ReturnType<typeof fakeGoogle>) => google.writes.map(({ method, body }) => [method, body.summary ?? body.title, body.description ?? body.notes, body.location]);
    const event = (method: string, name: string) => [method, `${name} title`, `${name} notes`, `${name} place`], task = (method: string, name: string) => [method, `${name} title`, `${name} notes`, undefined];

    for (const pinned of [false, true]) {
      config.api.syncOperationV1EncoderEnabled = pinned;

      // Google withdrew the access: the calendar stays connected. After a new sign-in the very same rows go out;
      // rows pinned to the old sign-in are refused, and the next change goes out with its text.
      {
        const f = await fixture(), { ids, waiting } = f;
        await f.loseAccess();
        assert.deepEqual(await f.deliverEvent(waiting.eventCreate).then(row => [row?.status, row?.errorCode]), ["blocked", "provider-reconnect-required"]);
        await f.deliverEvent(waiting.eventUpdate); for (const id of [waiting.taskCreate, waiting.taskUpdate]) await f.deliverTask(id);
        const { before, after } = await f.monthLater(); assert.equal(after.length, 6); assert.deepEqual(after, before, "the cleanup changes nothing");
        await f.restoreAccess();
        for (const key of ["eventCreate", "eventUpdate"] as const) { await requestEventDeliveryRetry(f.owner, ids[key], waiting[key]); assert.equal((await f.deliverEvent(waiting[key]))?.status, pinned ? "blocked" : "completed"); }
        for (const key of ["taskCreate", "taskUpdate"] as const) { const row = await f.deliverTask(waiting[key]); if (!pinned) assert.equal(row?.status, "completed"); }
        if (!pinned) assert.deepEqual(sent(f.google), [event("POST", "A"), event("PATCH", "B2"), task("POST", "C"), task("PATCH", "D2")]);
        else {
          assert.deepEqual(f.google.writes, []);
          const edit = (name: string) => ({ ...text(name), title: "New title" });
          // An event update sends only the fields of its own change, so this one changes all of them.
          for (const [key, change] of [["eventCreate", edit("A")], ["eventUpdate", text("B3")]] as const) assert.equal((await f.deliverEvent(await f.changeEvent(ids[key], f.connected.events, change)))?.status, "completed");
          for (const [key, change] of [["taskCreate", edit("C")], ["taskUpdate", edit("D2")]] as const) assert.equal((await f.deliverTask(await f.changeTask(ids[key], f.connected.tasks, change)))?.status, "completed");
          assert.deepEqual(sent(f.google), [["POST", "New title", "A notes", "A place"], event("PATCH", "B3"), ["POST", "New title", "C notes", undefined], ["PATCH", "New title", "D2 notes", undefined]]);
        }
      }

      // The person disconnected the account: its calendars go, the events and tasks stay in Musubi and are linked anew.
      {
        const f = await fixture(), { ids, waiting } = f;
        await removeExternalAccountData("google", f.owner, f.accountID);
        const { before, after } = await f.monthLater(), changes = Object.values(waiting);
        assert.deepEqual(after.filter(row => changes.includes(row.id)), before.filter(row => changes.includes(row.id)), "the cleanup leaves the stopped changes as they are");
        const stopped = new Map(after.map(row => [row.id, row])); assert.ok(changes.every(id => stopped.has(id)));
        for (const [key, name] of [["eventCreate", "A"], ["eventUpdate", "B2"], ["taskCreate", "C"], ["taskUpdate", "D2"]] as const) {
          const row = stopped.get(waiting[key])!; assert.equal(row.errorCode, "destination-disconnected"); assert.ok(JSON.stringify(row.payload).includes(`${name} title`));
        }
        await f.restoreAccess(); const again = await f.connect();
        for (const id of [waiting.eventCreate, waiting.eventUpdate]) await f.deliverEvent(id);
        for (const id of [waiting.taskCreate, waiting.taskUpdate]) await f.deliverTask(id);
        assert.deepEqual(f.google.writes, [], "a stopped row never goes to the calendar connected later");
        for (const id of [ids.eventCreate, ids.eventUpdate]) assert.equal((await f.deliverEvent(await f.changeEvent(id, again.events)))?.status, "completed");
        for (const id of [ids.taskCreate, ids.taskUpdate]) assert.equal((await f.deliverTask(await f.changeTask(id, again.tasks)))?.status, "completed");
        assert.equal((await f.deliverEvent(await f.changeEvent(ids.eventCreate, again.events, text("A3"))))?.status, "completed");
        assert.equal((await f.deliverTask(await f.changeTask(ids.taskCreate, again.tasks, text("C3"))))?.status, "completed");
        assert.deepEqual(sent(f.google), [event("POST", "A"), event("POST", "B2"), task("POST", "C"), task("POST", "D2"), event("PATCH", "A3"), task("PATCH", "C3")]);
      }
    }
  } finally {
    globalThis.fetch = originalFetch;
    await closeDb?.();
    try { if (created) await dropIdleDatabase((query, values) => admin.query(query, values), databaseName); } finally { await admin.end(); }
  }
  console.log("Reconnect after 31 days: creates and updates of events and tasks go out with their text: OK");
}

main().catch(error => { console.error(error); process.exitCode = 1; });
