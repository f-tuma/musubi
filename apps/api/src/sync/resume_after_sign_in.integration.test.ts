import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { Pool } from "pg";
import { eq, sql } from "drizzle-orm";
import type { Event, Task } from "@musubi/types";
// Test support shared with the reference conformance; pg is the only port it uses.
import { dropIdleDatabase } from "../../../sync-reference/conformance/sessions.mjs";

type Provider = "google" | "microsoft" | "caldav";
type Fields = Partial<{ title: string; description: string; location: string }>;
const PROVIDERS: readonly Provider[] = ["google", "microsoft", "caldav"];
const START = "2027-03-28T09:00:00", END = "2027-03-28T10:00:00";
const BASE = { title: "Base title", description: "Base notes", location: "Base place" };
const SCOPES = { google: "https://www.googleapis.com/auth/calendar.events,https://www.googleapis.com/auth/calendar.calendarlist.readonly,https://www.googleapis.com/auth/tasks",
  microsoft: "Calendars.ReadWrite,Tasks.ReadWrite" } as const;

/** The three providers as their adapters see them, holding one item each per
 * calendar. `writes` lists every accepted write; a write against another
 * version than the held one is answered 412. */
function fakeProviders() {
  type Item = { version: number; fields: Required<Fields>; sequence?: string };
  const items = new Map<string, Item>(), writes: { path: string; fields: Fields }[] = [];
  const state = { revoked: false, loseAnswer: false, onRefusal: undefined as (() => Promise<void>) | undefined }; let version = 0;
  const etag = (provider: Provider, item: Item) => provider === "microsoft" ? `W/"v${item.version}"` : `"v${item.version}"`;
  const providerOf = (path: string): Provider => path.startsWith("/dav/") ? "caldav" : path.startsWith("/v1.0/") ? "microsoft" : "google";
  const isTask = (path: string) => path.includes("/tasks/");
  const render = (path: string, item: Item): unknown => {
    const { title, description, location } = item.fields, id = path.split("/").pop()!, provider = providerOf(path);
    if (provider === "caldav") {
      const kind = id.startsWith("task") ? "VTODO" : "VEVENT", uid = id.replace(/\.ics$/, "");
      return ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Owned fixture//EN", `BEGIN:${kind}`, `UID:${uid}`, "DTSTAMP:20260901T000000Z", `SUMMARY:${title}`, `DESCRIPTION:${description}`, `SEQUENCE:${item.sequence ?? 0}`,
        ...(kind === "VEVENT" ? [`LOCATION:${location}`, "DTSTART:20270328T090000Z", "DTEND:20270328T100000Z"] : ["STATUS:NEEDS-ACTION"]), `END:${kind}`, "END:VCALENDAR", ""].join("\r\n");
    }
    if (isTask(path)) return provider === "google" ? { kind: "tasks#task", id, etag: etag(provider, item), title, notes: description, status: "needsAction" }
      : { id, "@odata.etag": etag(provider, item), title, body: { content: description, contentType: "text" }, importance: "normal", status: "notStarted", dueDateTime: null, startDateTime: null };
    return provider === "google"
      ? { id, etag: etag(provider, item), status: "confirmed", summary: title, description, location, organizer: { self: true }, attendees: [], start: { dateTime: `${START}Z` }, end: { dateTime: `${END}Z` } }
      : { id, "@odata.etag": etag(provider, item), type: "singleInstance", subject: title, body: { contentType: "text", content: description }, location: { displayName: location }, isCancelled: false, isOrganizer: true,
        isDraft: false, isAllDay: false, recurrence: null, seriesMasterId: null, attendees: [], isOnlineMeeting: false, onlineMeeting: null, onlineMeetingUrl: null, organizer: { emailAddress: { address: "self@example.test" } },
        start: { dateTime: START, timeZone: "UTC" }, end: { dateTime: END, timeZone: "UTC" } };
  };
  const written = (path: string, body: string): Fields => {
    if (providerOf(path) === "caldav") {
      const line = (name: string) => new RegExp(`^${name}(?:;[^:]*)?:(.*)$`, "m").exec(body)?.[1]?.trim() ?? "";
      return { title: line("SUMMARY"), description: line("DESCRIPTION"), ...(body.includes("BEGIN:VTODO") ? {} : { location: line("LOCATION") }) };
    }
    const value = JSON.parse(body) as Record<string, any>, fields: Fields = {};
    if ("summary" in value || "subject" in value || "title" in value) fields.title = value.summary ?? value.subject ?? value.title;
    if ("description" in value || "notes" in value || "body" in value) fields.description = (value.description ?? value.notes ?? value.body?.content ?? "").trim();
    if ("location" in value) fields.location = value.location?.displayName ?? value.location;
    return fields;
  };
  const xmlEscape = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url!, "http://fixture.test"), path = url.pathname, method = req.method!, provider = providerOf(path);
      let body = ""; for await (const chunk of req) body += chunk;
      const json = (value: unknown, status = 200) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
      const xml = (value: string) => { res.writeHead(207, { "content-type": "application/xml" }); res.end(`<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">${value}</d:multistatus>`); };
      const row = (href: string, props: string) => `<d:response><d:href>${xmlEscape(href)}</d:href><d:propstat><d:prop>${props}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
      if (state.revoked) {
        const during = state.onRefusal; state.onRefusal = undefined; await during?.();
        if (path.endsWith("/token")) return json({ error: "invalid_grant" }, 400);
        assert.equal(provider, "caldav", "no request without access"); res.writeHead(401); return res.end();
      }
      if (path.endsWith("/token")) return json({ access_token: "refreshed", expires_in: 3600 });
      if (method === "PROPFIND") return xml(row(path, body.includes("current-user-principal") ? "<d:current-user-principal><d:href>/dav/principal/</d:href></d:current-user-principal>"
        : body.includes("calendar-home-set") ? "<c:calendar-home-set><d:href>/dav/home/</d:href></c:calendar-home-set>"
        : body.includes("current-user-privilege-set") ? "<d:current-user-privilege-set><d:privilege><d:all/></d:privilege></d:current-user-privilege-set>" : "<d:resourcetype><d:collection/></d:resourcetype>"));
      if (method === "REPORT") {
        const href = new URL(/<(?:\w+:)?href[^>]*>([^<]+)<\/(?:\w+:)?href>/.exec(body)![1]!, "http://fixture.test").pathname, item = items.get(href); assert.ok(item, href);
        return xml(row(href, `<d:getetag>${xmlEscape(etag("caldav", item))}</d:getetag><c:calendar-data>${xmlEscape(String(render(href, item)))}</c:calendar-data>`));
      }
      const item = items.get(path);
      if (method === "GET") {
        if (item && provider === "caldav") { res.writeHead(200, { "content-type": "text/calendar", etag: etag(provider, item) }); return res.end(String(render(path, item))); }
        if (item) return json(render(path, item));
        const id = decodeURIComponent(path.split("/").pop()!);
        if (path === "/v1.0/me") return json({ id: "me", mail: "self@example.test" });
        if (path.startsWith("/v1.0/me/calendars/")) return json({ id, canEdit: true, owner: { address: "self@example.test" } });
        if (path.includes("/calendarList/") || path.includes("/lists/")) return json({ id, accessRole: "owner", isOwner: true });
        return json({}, 404);
      }
      assert.ok(item && ["PATCH", "PUT"].includes(method), `${method} ${path}`);
      const expected = req.headers["if-match"]; assert.ok(expected, "every write names the version it changes");
      if (expected !== etag(provider, item)) return json({ error: "changed" }, 412);
      const fields = written(path, body); writes.push({ path, fields });
      const after = { version: ++version, fields: { ...item.fields, ...fields }, sequence: /^SEQUENCE:(\d+)/m.exec(body)?.[1] }; items.set(path, after);
      if (state.loseAnswer) return void req.socket.destroy();
      if (provider === "caldav") { res.writeHead(204, { etag: etag(provider, after) }); return res.end(); }
      return json(render(path, after));
    } catch (error) { console.error(error); res.writeHead(500); res.end(); }
  });
  const change = (path: string, fields: Fields) => { const before = items.get(path); items.set(path, { version: ++version, fields: { ...BASE, ...before?.fields, ...fields } }); return etag(providerOf(path), items.get(path)!); };
  return { items, writes, state, server, change };
}

// Every due row of the database is delivered, so the test has a database of its own.
async function main() {
  assert.equal(process.env.ENVIRONMENT, "test", "Use a disposable test database");
  const adminUrl = process.env.DATABASE_URL; assert(adminUrl, "Explicit disposable PostgreSQL URL required");
  const databaseName = `resume_${randomUUID().replace(/-/g, "")}`, databaseUrl = new URL(adminUrl); databaseUrl.pathname = `/${databaseName}`;
  const admin = new Pool({ connectionString: adminUrl, max: 1 }), originalFetch = globalThis.fetch;
  const providers = fakeProviders();
  let created = false, closeDb: (() => Promise<void>) | undefined;
  try {
    await new Promise<void>(resolve => providers.server.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${(providers.server.address() as { port: number }).port}`;
    globalThis.fetch = (async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      assert.ok([origin, "https://www.googleapis.com", "https://tasks.googleapis.com", "https://oauth2.googleapis.com", "https://graph.microsoft.com", "https://login.microsoftonline.com"].includes(url.origin), `Unexpected request to ${url.origin}`);
      return Object.defineProperty(await originalFetch(url.origin === origin ? input : `${origin}${url.pathname}${url.search}`, init), "url", { value: url.href });
    }) as typeof fetch;
    await admin.query(`CREATE DATABASE "${databaseName}"`); created = true;
    process.env.DATABASE_URL = databaseUrl.href;
    const { account, calendarMembers, calendars, calendarTasks, db, eventOutbox, events, externalCalendars, externalEvents, externalTasks, getDueEventOutboxIDs, getDueTaskOutboxIDs, getEvent, getEventDeliveryStatus,
      getTaskDeliveryStatus, getTaskSnapshot, markOAuthAccountActive, patchEventAndCalendarLinks, requestEventDeliveryRetry, saveCaldavAccount, taskOutbox, taskOutboxSnapshot, tasks, updateOAuthTokens, updateTask, upsertExternalEvent, user } = await import("@musubi/db");
    closeDb = () => db.$client.end();
    const { config } = await import("@musubi/config");
    config.security.federationAllowPrivateHosts = true; // The CalDAV fixture is a loopback server.
    const { TaskSchema } = await import("@musubi/types");
    const { deliverEventOutbox } = await import("./event_delivery"), { deliverTaskOutbox } = await import("./task_delivery");
    const { getAdapter, prepareEventWrites, prepareTaskWrites } = await import("./engine");
    const { encryptSecret } = await import("./crypto");
    const { migrateDatabase } = await import("@musubi/db/migrate");
    await migrateDatabase();
    assert.equal(config.api.syncOperationV1EncoderEnabled, true, "pinned operations are the default");

    async function fixture(provider: Provider, kind: "event" | "task") {
      providers.state.revoked = providers.state.loseAnswer = false; providers.writes.length = 0;
      const owner = `resume-${randomUUID()}`, calendarID = randomUUID(), itemID = randomUUID(), collection = randomUUID();
      await db.insert(user).values({ id: owner, name: "Owner", email: `${owner}@example.test` });
      const tokens = () => ({ accessToken: "access", refreshToken: "refresh", accessTokenExpiresAt: new Date(Date.now() + 3_600_000) });
      const connectDav = () => saveCaldavAccount(owner, `${origin}/dav/`, "fixture", encryptSecret(randomUUID()));
      const accountID = provider === "caldav" ? (await connectDav())!.id : randomUUID();
      if (provider !== "caldav") await db.insert(account).values({ id: randomUUID(), userId: owner, providerId: provider, accountId: accountID, scope: SCOPES[provider], ...tokens() });
      const native = `${kind}-${itemID}`;
      const path = provider === "caldav" ? `/dav/home/${collection}/${native}.ics`
        : provider === "google" ? kind === "event" ? `/calendar/v3/calendars/${collection}/events/${native}` : `/tasks/v1/lists/${collection}/tasks/${native}`
        : kind === "event" ? `/v1.0/me/calendars/${collection}/events/${native}` : `/v1.0/me/todo/lists/${collection}/tasks/${native}`;
      const externalID = provider === "caldav" ? `${origin}${path}` : native, icalUid = provider === "caldav" ? native : null;
      const externalCalendarID = provider === "caldav" ? `${origin}/dav/home/${collection}/` : kind === "event" ? collection : `musubi-${provider}-task-list:${collection}`;
      await db.insert(calendars).values({ id: calendarID, creatorID: owner, name: provider, color: "#112233" });
      await db.insert(calendarMembers).values({ calendarID, userID: owner, role: "owner" });
      const [source] = await db.insert(externalCalendars).values({ calendarID, provider, userID: owner, accountID, externalCalendarID, supportsEvents: kind === "event", supportsTasks: kind === "task" }).returning();
      const etag = providers.change(path, BASE);
      /** A pull of the event as it is at the provider now. */
      const pull = async () => {
        const item = providers.items.get(path)!, version = provider === "microsoft" ? `W/"v${item.version}"` : `"v${item.version}"`;
        await upsertExternalEvent(provider, owner, calendarID, externalCalendarID, externalID, { ...item.fields, organizer: owner, color: "#112233", start: new Date(`${START}Z`), end: new Date(`${END}Z`),
          isAllDay: false, recurrence: null, url: null }, version, icalUid);
      };
      let id: string = itemID;
      if (kind === "event") {
        await pull();
        id = (await db.select().from(externalEvents).where(eq(externalEvents.externalEventID, externalID)))[0]!.eventID;
      } else {
        await db.insert(tasks).values({ id, creatorID: owner, calendarID, originCalendarID: calendarID, revision: 1, title: BASE.title, description: BASE.description });
        await db.insert(calendarTasks).values({ taskID: id, calendarID });
        const task = TaskSchema.parse({ id, creatorID: owner, calendarID, title: BASE.title, description: BASE.description });
        await db.insert(externalTasks).values({ taskID: id, calendarID, provider, externalCalendarID, externalTaskID: externalID, etag, icalUid, accountID, externalCalendarLinkID: source!.id,
          providerAccessRevision: source!.providerAccessRevision, projectionBaseline: { ...getAdapter(provider)!.projectTask!(task) }, acceptedRevision: 1 });
      }
      const durable = () => ({ actorID: owner, mutationID: randomUUID() });
      const table = kind === "event" ? eventOutbox : taskOutbox;
      const rows = async () => (await db.select().from(table).where(eq(table.userID, owner))).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
      /** A change as its handler makes it; the result is the id of its row. */
      const edit = async (fields: Fields) => {
        const identity = durable();
        if (kind === "event") {
          const previous: Event = { ...await getEvent(id), calendars: [calendarID] }, event = { ...previous, ...fields };
          const prepared = await prepareEventWrites([{ event, previous, calendarIDs: [calendarID], action: "update", patch: fields }], identity);
          assert.equal((await patchEventAndCalendarLinks(id, previous.revision!, fields, false, prepared.outbox)).status, "saved");
        } else {
          const before = (await getTaskSnapshot(id))!, { location: _none, ...content } = fields;
          const wire: Task = taskOutboxSnapshot({ ...before, ...content }, [calendarID]);
          assert.ok(await updateTask(id, content, { ...identity, expectedRevision: before.revision, preparedDestinations: await prepareTaskWrites(wire, [{ calendarID, action: "update" }]) }));
        }
        const row = (await rows()).find(row => row.mutationID === identity.mutationID)!;
        assert.equal(!!row.payload.operationEnvelope, config.api.syncOperationV1EncoderEnabled, "the change is a pinned operation unless the encoder is off"); return row.id;
      };
      /** What the background delivery does by itself: every row that is due, until none is. */
      const background = async () => {
        for (let pass = 0; pass < 8; pass++) {
          const due = kind === "event" ? await getDueEventOutboxIDs() : await getDueTaskOutboxIDs(), own = (await rows()).filter(row => due.some(({ id }) => id === row.id));
          if (!own.length) return;
          for (const row of own) await (kind === "event" ? deliverEventOutbox(row.id, getAdapter) : deliverTaskOutbox(row.id, getAdapter));
        }
        assert.fail("the background delivery never settles");
      };
      /** The wait of every retry passes. */
      const elapse = () => db.update(table).set({ nextAttemptAt: sql`clock_timestamp()` }).where(eq(table.userID, owner));
      const loseAccess = async () => {
        providers.state.revoked = true;
        if (provider !== "caldav") await updateOAuthTokens(owner, provider, accountID, { ...tokens(), accessTokenExpiresAt: new Date(0) });
      };
      /** A new sign-in, as its callback and the CalDAV connect form store it. */
      const signIn = async () => {
        if (provider === "caldav") await connectDav();
        else { assert.ok(await updateOAuthTokens(owner, provider, accountID, { ...tokens(), scope: SCOPES[provider] })); await markOAuthAccountActive(owner, provider, accountID); }
        providers.state.revoked = false;
      };
      const states = async () => (await rows()).map(row => [row.status, row.errorCode]);
      return { provider, kind, owner, id, path, source: source!, pull, edit, rows, states, background, elapse, loseAccess, signIn,
        native: () => providers.items.get(path)!.fields, sent: () => providers.writes.filter(write => write.path === path).map(write => write.fields),
        /** What the person sees of the change, by its item. */
        shown: async () => (kind === "event" ? await getEventDeliveryStatus(owner, id) : await getTaskDeliveryStatus(owner, id)).targets[0]!,
        retry: (operationID: string) => requestEventDeliveryRetry(owner, id, operationID),
        /** Rows as a release before the resume left them after a new sign-in. */
        leaveStopped: () => db.update(table).set({ status: "blocked", errorCode: "delivery-source-changed", uncertain: false }).where(eq(table.userID, owner)),
        change: (values: Partial<typeof eventOutbox.$inferInsert & typeof taskOutbox.$inferInsert>) => db.update(table).set(values).where(eq(table.userID, owner)),
        /** The provider made the event private: its content was withdrawn from Musubi. */
        retirePrivacy: () => db.update(events).set({ providerReadRetiredRevision: sql`${events.revision}` }).where(eq(events.id, id)),
        /** The calendar's access role really changed at the provider. */
        changeAccess: () => db.update(externalCalendars).set({ providerAccessRevision: sql`${externalCalendars.providerAccessRevision} + 1` }).where(eq(externalCalendars.id, source!.id)) };
    }
    type Fixture = Awaited<ReturnType<typeof fixture>>;
    const first = { title: "First title", description: "First notes", location: "First place" };
    const whole = (f: Fixture, fields: Fields) => ({ ...BASE, ...fields, ...(f.kind === "task" ? { location: BASE.location } : {}) });
    /** Changes stopped because the access was lost before their delivery, never sent. */
    const stopped = async (provider: Provider, kind: "event" | "task", ...edits: Fields[]) => {
      const f = await fixture(provider, kind);
      for (const fields of edits.length ? edits : [first]) await f.edit(fields);
      await f.loseAccess(); await f.background(); await f.elapse(); await f.background(); assert.deepEqual(f.sent(), []);
      return f;
    };
    /** Tasks of an unreachable provider wait for their next try, so that wait passes too. */
    const deliver = async (f: Fixture) => { if (f.kind === "task") await f.elapse(); await f.background(); };
    const cases: Record<string, (provider: Provider, kind: "event" | "task") => Promise<void>> = {
      async "goes out by itself after the new sign-in"(provider, kind) {
        const f = await stopped(provider, kind); await f.signIn();
        if (kind === "event") await f.pull(); // The sync of the new sign-in reads the event unchanged.
        await deliver(f);
        assert.deepEqual(await f.states(), [["completed", null]]); assert.deepEqual(f.native(), whole(f, first)); assert.equal(f.sent().length, 1);
      },
      async "changed at the provider meanwhile is a conflict"(provider, kind) {
        const f = await stopped(provider, kind); providers.change(f.path, { title: "Theirs" }); await f.signIn(); await deliver(f);
        assert.deepEqual((await f.states()).map(([status]) => status), ["conflict"]); assert.deepEqual(f.sent(), []); assert.equal(f.native().title, "Theirs");
        assert.equal((await f.shown()).status, "conflict", "the person sees the conflict");
      },
      async "a newer edit made before the loss follows"(provider, kind) {
        const f = await stopped(provider, kind, first, { title: "Second title" }); await f.signIn(); await deliver(f);
        assert.deepEqual((await f.states()).map(([status]) => status), ["completed", "completed"]); assert.deepEqual(f.native(), whole(f, { ...first, title: "Second title" }));
      },
      async "a newer edit made after the new sign-in follows"(provider, kind) {
        const f = await stopped(provider, kind); await f.signIn(); await f.edit({ title: "Second title" }); await deliver(f);
        assert.deepEqual((await f.states()).map(([status]) => status), ["completed", "completed"]); assert.deepEqual(f.native(), whole(f, { ...first, title: "Second title" }));
      },
      async "a new sign-in made while the attempt is refused"(provider, kind) {
        const f = await fixture(provider, kind); await f.edit(first); await f.loseAccess();
        providers.state.onRefusal = f.signIn; await deliver(f); await deliver(f);
        assert.deepEqual(await f.states(), [["completed", null]]); assert.deepEqual(f.native(), whole(f, first)); assert.equal(f.sent().length, 1);
      },
      async "a change behind one delivered under the earlier sign-in"(provider, kind) {
        const f = await fixture(provider, kind); await f.edit(first); await deliver(f); await f.edit({ title: "Second title" });
        await f.loseAccess(); await f.background(); await f.signIn(); await deliver(f);
        assert.deepEqual((await f.states()).map(([status]) => status), ["completed", "completed"]); assert.deepEqual(f.native(), whole(f, { ...first, title: "Second title" }));
      },
      async "a row an earlier release left stopped goes out with the next edit"(provider, kind) {
        const f = await stopped(provider, kind); await f.signIn(); await f.leaveStopped(); await f.edit({ title: "Second title" }); await deliver(f);
        assert.deepEqual((await f.states()).map(([status]) => status), ["completed", "completed"]); assert.deepEqual(f.native(), whole(f, { ...first, title: "Second title" }));
      },
      async "a row an earlier release left stopped goes out with Retry"(provider, kind) {
        if (kind === "task") return; // A stopped task is offered Discard, or goes out with the next edit or sign-in.
        const f = await stopped(provider, kind); await f.signIn(); await f.leaveStopped(); await f.retry((await f.rows())[0]!.id); await deliver(f);
        assert.deepEqual(await f.states(), [["completed", null]]); assert.deepEqual(f.native(), whole(f, first));
      },
      async "a changed access retires the change and the next edit carries its fields"(provider, kind) {
        const f = await stopped(provider, kind); await f.changeAccess(); await f.signIn(); await deliver(f); assert.deepEqual(f.sent(), []);
        if (kind === "event") await f.pull();
        await f.edit({ title: "Second title" }); await deliver(f);
        assert.deepEqual((await f.states()).map(([status]) => status), ["cancelled", "completed"]); assert.deepEqual(f.native(), whole(f, { ...first, title: "Second title" }));
      },
      async "a change without a pinned operation goes out too"(provider, kind) {
        config.api.syncOperationV1EncoderEnabled = false;
        try {
          const f = await stopped(provider, kind); await f.signIn(); await deliver(f);
          assert.deepEqual(await f.states(), [["completed", null]]); assert.deepEqual(f.native(), whole(f, first)); assert.equal(f.sent().length, 1);
        } finally { config.api.syncOperationV1EncoderEnabled = true; }
      },
      async "a change that may be written is only checked"(provider, kind) {
        const f = await fixture(provider, kind); await f.edit(first); providers.state.loseAnswer = true; await deliver(f); providers.state.loseAnswer = false; assert.equal(f.sent().length, 1);
        await f.loseAccess(); await f.leaveStopped(); await f.change({ uncertain: true }); await f.signIn();
        assert.deepEqual((await f.rows()).map(row => [row.status, row.uncertain]), [["unconfirmed", true]]);
        await deliver(f); assert.deepEqual(await f.states(), [["completed", null]]); assert.equal(f.sent().length, 1);
      },
      async "a provider version the person has not seen keeps the change stopped"(provider, kind) {
        const f = await stopped(provider, kind), seen = { title: "Theirs", etag: "theirs", isEcho: false };
        await f.leaveStopped(); await f.change({ remoteSnapshot: seen as never }); const before = await f.rows(); await f.signIn(); await deliver(f);
        assert.deepEqual((await f.rows()).map(row => [row.status, row.errorCode, row.remoteSnapshot]), before.map(row => ["blocked", row.errorCode, seen])); assert.deepEqual(f.sent(), []);
      },
      async "a change retired for privacy gives no content to the next edit"(provider, kind) {
        if (kind === "task") return; // A task has no private reading.
        const f = await stopped(provider, kind); await f.retirePrivacy(); await f.signIn(); await f.leaveStopped(); await f.edit({ title: "Second title" });
        const [retired, next] = await f.rows() as (typeof eventOutbox.$inferSelect)[];
        assert.deepEqual([retired!.status, retired!.errorCode], ["cancelled", "superseded-admission-generation"]); assert.deepEqual(Object.keys(next!.payload.patch!), ["title"]);
        await deliver(f); assert.deepEqual(f.native(), whole(f, { title: "Second title" }));
      },
    };
    const failures: string[] = [];
    for (const [name, run] of Object.entries(cases)) for (const kind of ["event", "task"] as const) for (const provider of PROVIDERS) {
      try { await run(provider, kind); } catch (error) { failures.push(`${provider} ${kind}: ${name}: ${JSON.stringify(error instanceof assert.AssertionError ? error.actual : String(error))}`); }
    }
    assert.deepEqual(failures, []);
  } finally {
    globalThis.fetch = originalFetch;
    await closeDb?.();
    await new Promise<void>(resolve => { providers.server.close(() => resolve()); providers.server.closeAllConnections(); });
    try { if (created) await dropIdleDatabase((query, values) => admin.query(query, values), databaseName); } finally { await admin.end(); }
  }
  console.log("Changes stopped without access go out after a new sign-in: OK");
}

main().catch(error => { console.error(error); process.exitCode = 1; });
