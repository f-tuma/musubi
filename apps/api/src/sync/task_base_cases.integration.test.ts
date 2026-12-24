import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { mock } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import express from "express";
import { asc, eq, inArray, sql } from "drizzle-orm";
import { CLIENT_VERSION_HEADER, PRODUCT_VERSION, TaskSchema, type TaskDelivery } from "@musubi/types";
import { taskDeliveryCanDiscard } from "@musubi/calendar";
import { db, user, account as authAccount, CALENDAR_SCOPE, TASK_SCOPE, calendars, calendarMembers, calendarTasks, tasks, externalCalendars, externalTasks, taskOutbox,
  saveCaldavAccount, replaceMemberToken, linkTask, upsertExternalTask, deleteExternalTask, reconcileCaldavReadAccess, purgeFinishedRecords } from "@musubi/db";
import { issueMemberToken } from "../federation_tokens";
import { registerTaskRoutes } from "../task_routes";
import { requireAuth } from "../middleware/require_auth";
import { middlewareErrorHandler } from "../middleware/error_handler";
import { handlerStream, notifyCalendarMembers } from "../handlers/stream";
import { handlerDiscardTaskRecurrence } from "../handlers/tasks";
import { icalToNormalizedTask } from "./adapters/caldav";
import { toGoogleTask, toNormalizedGoogleTask } from "./adapters/google";
import { toGraphTask, toNormalizedMicrosoftTask } from "./adapters/microsoft";
import { canonicalTaskProjection } from "./task_write";
import { encryptSecret } from "./crypto";
import { deliverTaskOutbox, getAdapter } from "./engine";
import { deliverTaskOutbox as attemptTaskOutbox } from "./task_delivery";

// Every order of the steps that decide what a task change is written
// against, for a CalDAV, a Google Tasks and a Microsoft To Do home, over HTTP
// through the task API: an edit or a delete in Musubi while the calendar is
// out of reach, a change in the calendar, a pull of it, a repair of the
// calendar access, delivery, and a delivery whose write lands but whose
// response is lost. A small model of the rule (a change is sent
// against the version the person last saw in Musubi) says how each order must
// end; docs/testing/task-base-cases.md is that table, and the run compares it
// with what the model and every provider give.
async function main() {
  assert.equal(process.env.ENVIRONMENT, "test", "Use a disposable test database");
  const owner = `task-base-after-pull-${randomUUID()}`;
  // Native items by path. Every write checks If-Match and mints a new version.
  const items = new Map<string, { body: string; etag: string }>();
  let versions = 0, online = true, loseResponse = false;
  // The orders run side by side, each on its own calendar: a calendar out of
  // reach, or whose next answer is lost, is held by its id (the first id in
  // a request's path). The other cases switch the whole fixture.
  const offline = new Set<string>(), losing = new Set<string>();
  const laneOf = (pathname: string) => /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/.exec(decodeURIComponent(pathname))?.[0];
  // A calendar change made, and pulled, right after a write lands, before its
  // answer. `staleRead`: the delivery's next read of the item still shows its
  // write, as a read back made before that change would.
  let duringWrite: { path: string; staleRead: boolean; run: () => Promise<void> } | undefined, staleRead: { path: string; item: { body: string; etag: string } } | undefined;
  const raceAfterWrite = async (path: string) => {
    const race = duringWrite;
    if (race?.path !== path) return;
    duringWrite = undefined;
    if (race.staleRead) staleRead = { path, item: items.get(path)! };
    await race.run();
  };
  const readItem = (path: string) => {
    if (staleRead?.path !== path) return items.get(path);
    const item = staleRead.item; staleRead = undefined; return item;
  };
  const xmlEscape = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const next = (quoted: boolean) => quoted ? `"v${++versions}"` : `W/"v${++versions}"`;
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url!, "http://fixture.test"), method = req.method!;
      let body = ""; for await (const chunk of req) body += chunk;
      const lane = laneOf(url.pathname);
      if (!online || lane && offline.has(lane)) { res.writeHead(503); return res.end(); }
      const loses = () => loseResponse || Boolean(lane && losing.has(lane));
      const json = (status: number, value: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
      const xml = (href: string, props: string) => { res.writeHead(207, { "content-type": "application/xml" }); res.end(`<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:response><d:href>${xmlEscape(href)}</d:href><d:propstat><d:prop>${props}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`); };
      if (method === "PROPFIND") return xml(url.pathname, body.includes("current-user-principal") ? "<d:current-user-principal><d:href>/dav/principal/</d:href></d:current-user-principal>"
        : body.includes("calendar-home-set") ? "<c:calendar-home-set><d:href>/dav/home/</d:href></c:calendar-home-set>"
        : body.includes("current-user-privilege-set") ? "<d:current-user-privilege-set><d:privilege><d:all/></d:privilege></d:current-user-privilege-set>"
        : "<d:resourcetype><d:collection/><c:calendar/></d:resourcetype>");
      if (method === "REPORT") {
        const href = new URL(/<(?:\w+:)?href[^>]*>([^<]+)<\/(?:\w+:)?href>/.exec(body)![1]!, "http://fixture.test").pathname, item = readItem(href)!;
        return xml(href, `<d:getetag>${xmlEscape(item.etag)}</d:getetag><c:calendar-data>${xmlEscape(item.body)}</c:calendar-data>`);
      }
      const list = /^\/(?:tasks\/v1\/users\/@me\/lists|graph\/me\/todo\/lists)\/([^/]+)$/.exec(url.pathname);
      if (list && method === "GET") return json(200, { id: decodeURIComponent(list[1]!), isOwner: true });
      const dav = url.pathname.startsWith("/dav/"), item = method === "GET" ? readItem(url.pathname) : items.get(url.pathname);
      if (method === "GET") {
        if (!item) { res.writeHead(404); return res.end(); }
        if (dav) { res.writeHead(200, { "content-type": "text/calendar", etag: item.etag }); return res.end(item.body); }
        return json(200, JSON.parse(item.body));
      }
      if (!item && method !== "PUT") { res.writeHead(404); return res.end(); }
      if ((req.headers["if-match"] ?? null) !== (item?.etag ?? null)) { res.writeHead(412); return res.end(); }
      // The write lands; with loseResponse the connection drops before the answer.
      const lost = () => { loseResponse = false; if (lane) losing.delete(lane); req.socket.destroy(); };
      if (method === "DELETE") { items.delete(url.pathname); if (loses()) return lost(); res.writeHead(204); return res.end(); }
      if (dav) {
        assert.equal(method, "PUT"); const etag = next(true); items.set(url.pathname, { body, etag });
        await raceAfterWrite(url.pathname);
        if (loses()) return lost();
        res.writeHead(204, { etag }); return res.end();
      }
      assert.equal(method, "PATCH");
      const google = url.pathname.startsWith("/tasks/v1/"), etag = next(google);
      const merged = { ...JSON.parse(item!.body), ...JSON.parse(body), ...(google ? { etag } : { "@odata.etag": etag }) };
      items.set(url.pathname, { body: JSON.stringify(merged), etag });
      await raceAfterWrite(url.pathname);
      if (loses()) return lost();
      return json(200, merged);
    } catch (error) { res.writeHead(500); res.end(String(error)); }
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const app = express(); app.use(express.json()); registerTaskRoutes(app);
  // The discard route without its per-person limit, which a few hundred
  // orders for one owner would exceed.
  app.post("/discard/:taskId/:operationId", requireAuth, (req, res, next) => { handlerDiscardTaskRecurrence(req, res).catch(next); });
  app.get("/stream", requireAuth, handlerStream); app.use(middlewareErrorHandler);
  const api = app.listen(0, "127.0.0.1"); await new Promise<void>(resolve => api.once("listening", resolve));
  const apiOrigin = `http://127.0.0.1:${(api.address() as { port: number }).port}`;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin === "https://tasks.googleapis.com") return originalFetch(`${origin}${url.pathname}${url.search}`, init);
    if (url.origin === "https://graph.microsoft.com") return originalFetch(`${origin}/graph${url.pathname.replace(/^\/v1\.0/, "")}${url.search}`, init);
    assert.ok(url.origin === origin || url.origin === apiOrigin, "no live provider");
    return originalFetch(input, init);
  };
  const token = issueMemberToken();
  await db.insert(user).values({ id: owner, name: "Task base after pull", email: `${owner}@federated.invalid`, isExternal: true });
  await replaceMemberToken(owner, token.tokenHash);
  const headers = { authorization: `Bearer ${token.raw}`, [CLIENT_VERSION_HEADER]: PRODUCT_VERSION, "content-type": "application/json" };
  const stream = await fetch(`${apiOrigin}/stream`, { headers });
  const reader = stream.body!.getReader(), decoder = new TextDecoder();
  let buffered = "";
  // The handler's delivery ends with an external_sync event to the owner. It
  // does not say which change it was, so a wait asks for its own change again
  // after every event; it listens before it asks, so it misses none.
  let event!: Promise<void>, arrived!: () => void, streamEnded!: (error: unknown) => void;
  const listen = () => { event = new Promise<void>((resolve, reject) => { arrived = resolve; streamEnded = reject; }); event.catch(() => undefined); };
  listen();
  // The events reach the stream in the order the server writes them, so a
  // mark written to it arrives after every event written before it.
  let syncs = 0, closed: unknown;
  const marks = new Map<string, { resolve: (syncs: number) => void; reject: (error: unknown) => void }>();
  const syncsSoFar = () => new Promise<number>((resolve, reject) => {
    if (closed) return reject(closed);
    const id = randomUUID(); marks.set(id, { resolve, reject });
    notifyCalendarMembers([owner], "task-base-mark", { id });
  });
  void (async () => {
    for (;;) {
      const end = buffered.indexOf("\n\n");
      if (end >= 0) {
        const data = /^data: (.*)$/m.exec(buffered.slice(0, end))?.[1]; buffered = buffered.slice(end + 2);
        const parsed = data ? JSON.parse(data) as { type: string; payload: { id?: string } } : undefined;
        if (parsed?.type === "external_sync") { syncs++; arrived(); listen(); }
        if (parsed?.type === "task-base-mark") { marks.get(parsed.payload.id!)?.resolve(syncs); marks.delete(parsed.payload.id!); }
        continue;
      }
      const { value, done } = await reader.read();
      if (done) throw new Error("The event stream closed.");
      buffered += decoder.decode(value, { stream: true });
    }
  })().catch(error => { closed = error; streamEnded(error); for (const mark of marks.values()) mark.reject(error); marks.clear(); });
  const delivered = async (changeID: string) => {
    for (;;) {
      const next = event;
      const [row] = await db.select({ status: taskOutbox.status }).from(taskOutbox).where(eq(taskOutbox.id, changeID));
      if (row!.status !== "pending" && row!.status !== "attempting") return;
      await next;
    }
  };
  try {
    const dav = await saveCaldavAccount(owner, `${origin}/dav/`, "fixture", encryptSecret("fixture"));
    const googleAccount = randomUUID(), microsoftAccount = randomUUID();
    await db.insert(authAccount).values([
      { id: randomUUID(), userId: owner, providerId: "google", accountId: googleAccount, scope: TASK_SCOPE.google, accessToken: "fixture.access", refreshToken: "fixture.refresh", accessTokenExpiresAt: new Date(Date.now() + 3_600_000) },
      { id: randomUUID(), userId: owner, providerId: "microsoft", accountId: microsoftAccount, scope: `${CALENDAR_SCOPE.microsoft},${TASK_SCOPE.microsoft}`, accessToken: "fixture.access", refreshToken: "fixture.refresh", accessTokenExpiresAt: new Date(Date.now() + 3_600_000) },
    ]);
    const due = new Date("2026-10-19T16:00:00Z");
    type Native = { title: string; completed: boolean };
    // Each provider: where its native item lives, how to render one, and how
    // a pull reads it back (canonical values plus the projection baseline).
    const providers = {
      caldav: {
        accountID: dav.id, collection: (id: string) => `${origin}/dav/home/${id}/`,
        path: (id: string, taskID: string) => `/dav/home/${id}/${taskID}.ics`, externalTaskID: (id: string, taskID: string) => `${origin}/dav/home/${id}/${taskID}.ics`,
        render: (taskID: string, { title, completed }: Native) => ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Owned fixture//EN", "BEGIN:VTODO", `UID:${taskID}`, "DTSTAMP:20260901T000000Z",
          `SUMMARY:${title}`, "DUE:20261019T160000Z", `STATUS:${completed ? "COMPLETED" : "NEEDS-ACTION"}`, "END:VTODO", "END:VCALENDAR", ""].join("\r\n"),
        read: (externalTaskID: string, body: string, etag: string) => {
          const task = icalToNormalizedTask({ url: externalTaskID, etag, data: body })!;
          return { task, icalUid: task.icalUid ?? null, projection: canonicalTaskProjection(task) };
        },
        quoted: true,
      },
      google: {
        accountID: googleAccount, collection: (id: string) => `musubi-google-task-list:${id}`,
        path: (id: string, taskID: string) => `/tasks/v1/lists/${id}/tasks/${taskID}`, externalTaskID: (_id: string, taskID: string) => taskID,
        render: (taskID: string, { title, completed }: Native) => JSON.stringify({ kind: "tasks#task", id: taskID, title, notes: null, due: "2026-10-19T00:00:00.000Z", status: completed ? "completed" : "needsAction" }),
        read: (_externalTaskID: string, body: string, etag: string) => {
          const task = toNormalizedGoogleTask({ ...JSON.parse(body), etag });
          return { task, icalUid: null, projection: toGoogleTask(TaskSchema.parse({ ...task, id: randomUUID(), creatorID: owner, calendarID: randomUUID() })) };
        },
        quoted: true,
      },
      microsoft: {
        accountID: microsoftAccount, collection: (id: string) => `musubi-microsoft-task-list:${id}`,
        path: (id: string, taskID: string) => `/graph/me/todo/lists/${id}/tasks/${taskID}`, externalTaskID: (_id: string, taskID: string) => taskID,
        render: (taskID: string, { title, completed }: Native) => JSON.stringify({ id: taskID, title, body: { content: "", contentType: "text" }, importance: "normal",
          dueDateTime: { dateTime: "2026-10-19T16:00:00.0000000", timeZone: "UTC" }, startDateTime: null, status: completed ? "completed" : "notStarted" }),
        read: (_externalTaskID: string, body: string, etag: string) => {
          const task = toNormalizedMicrosoftTask({ ...JSON.parse(body), "@odata.etag": etag });
          return { task, icalUid: null, projection: toGraphTask(TaskSchema.parse({ ...task, id: randomUUID(), creatorID: owner, calendarID: randomUUID() })) };
        },
        quoted: false,
      },
    } as const;
    type Provider = keyof typeof providers;
    // A JSON item carries its version in the body, as Google and Graph send it.
    const store = (provider: Provider, path: string, body: string, etag: string) => items.set(path, { etag,
      body: provider === "caldav" ? body : JSON.stringify({ ...JSON.parse(body), ...(provider === "google" ? { etag } : { "@odata.etag": etag }) }) });
    const revision = async (taskID: string) => (await db.select({ revision: tasks.revision }).from(tasks).where(eq(tasks.id, taskID)))[0]!.revision;
    const rows = (taskID: string) => db.select().from(taskOutbox).where(eq(taskOutbox.taskID, taskID)).orderBy(asc(taskOutbox.createdAt), asc(taskOutbox.position));
    // An imported task as a pull leaves it.
    const seed = async (provider: Provider) => {
      const p = providers[provider], calendarID = randomUUID(), taskID = randomUUID(), externalCalendarID = p.collection(calendarID);
      const externalTaskID = p.externalTaskID(calendarID, taskID), path = p.path(calendarID, taskID), etag = next(p.quoted);
      store(provider, path, p.render(taskID, { title: "Water", completed: false }), etag);
      await db.insert(calendars).values({ id: calendarID, creatorID: owner, name: provider, color: "#112233" });
      await db.insert(calendarMembers).values({ calendarID, userID: owner, role: "owner" });
      const [source] = await db.insert(externalCalendars).values({ calendarID, provider, userID: owner, accountID: p.accountID, externalCalendarID, supportsEvents: false, supportsTasks: true }).returning();
      const read = p.read(externalTaskID, items.get(path)!.body, etag);
      await db.insert(tasks).values({ id: taskID, creatorID: owner, calendarID, originCalendarID: calendarID, revision: 1, title: read.task.title, status: read.task.status,
        due: read.task.due ?? due, isAllDay: read.task.isAllDay });
      await db.insert(calendarTasks).values({ taskID, calendarID });
      await db.insert(externalTasks).values({ taskID, calendarID, provider, externalCalendarID, externalTaskID, etag, icalUid: read.icalUid, accountID: p.accountID,
        externalCalendarLinkID: source!.id, providerAccessRevision: source!.providerAccessRevision, projectionBaseline: read.projection, acceptedRevision: 1 });
      return { provider, taskID, calendarID, externalTaskID, path, source: source! };
    };
    type Seeded = Awaited<ReturnType<typeof seed>>;
    // A change made in the calendar, outside Musubi.
    const changeRemotely = (seeded: Seeded, title: string) => {
      const p = providers[seeded.provider];
      store(seeded.provider, seeded.path, p.render(seeded.taskID, { title, completed: false }), next(p.quoted));
    };
    const native = (seeded: Seeded) => {
      const item = items.get(seeded.path);
      if (!item) return null;
      if (seeded.provider !== "caldav") { const value = JSON.parse(item.body); return { title: value.title as string, completed: value.status === "completed" }; }
      return { title: /^SUMMARY:(.*)$/m.exec(item.body)![1]!, completed: /^STATUS:COMPLETED$/m.test(item.body) };
    };
    const scopeOf = async (seeded: Seeded) => {
      const [source] = await db.select().from(externalCalendars).where(eq(externalCalendars.id, seeded.source.id));
      return { sourceID: source!.id, accountID: source!.accountID, providerAccessRevision: source!.providerAccessRevision };
    };
    // A pull of the item as the sync engine applies it.
    const pull = async (seeded: Seeded) => {
      const p = providers[seeded.provider], item = items.get(seeded.path), scope = await scopeOf(seeded);
      if (!item) return;
      const { task, icalUid, projection } = p.read(seeded.externalTaskID, item.body, item.etag);
      const values = { title: task.title, description: task.description, status: task.status, start: task.start, due: task.due, isAllDay: task.isAllDay, completedAt: task.completedAt,
        percentComplete: task.percentComplete, priority: task.priority, recurrence: task.recurrence, relatedTo: task.relatedTo, sequence: task.sequence, url: task.url };
      await upsertExternalTask(seeded.provider, owner, seeded.calendarID, seeded.source.externalCalendarID, seeded.externalTaskID, values, item.etag, icalUid, undefined, scope, projection);
    };
    // A repair of the calendar access: discovery records a new access role.
    // Google Tasks and To Do lists have no discovery of their own, so their
    // revision moves as the event discovery of the same account moves it.
    const repair = async (seeded: Seeded, readFreeBusy: boolean) => {
      if (seeded.provider === "caldav") {
        assert.notEqual(await reconcileCaldavReadAccess(owner, seeded.source.accountID, seeded.calendarID, { read: true, readFreeBusy }, false), false);
        return;
      }
      await db.update(externalCalendars).set({ providerAccessRevision: sql`${externalCalendars.providerAccessRevision} + 1`, sourceGeneration: sql`${externalCalendars.sourceGeneration} + 1`,
        checkpointRevision: sql`${externalCalendars.checkpointRevision} + 1`, cursor: null, readCoverage: null }).where(eq(externalCalendars.id, seeded.source.id));
    };
    const settled = ["completed", "not-needed", "cancelled"];
    // A change made in Musubi while the calendar is out of reach. Its own
    // delivery runs once when nothing waits before it, and is not written.
    // `lane`: the calendar of an order running beside others; without it the
    // whole fixture is switched.
    const reach = (lane: string | undefined, on: boolean) => { if (!lane) online = on; else if (on) offline.delete(lane); else offline.add(lane); };
    const local = async (taskID: string, method: string, path: string, body: unknown, lane?: string) => {
      reach(lane, false);
      const before = new Set((await rows(taskID)).map(row => row.id));
      const response = await fetch(apiOrigin + path, { method, headers, body: JSON.stringify(body) });
      assert.ok(response.status < 300, `${method} ${path}: ${response.status} ${await response.clone().text()}`);
      const after = await rows(taskID);
      for (const row of after.filter(row => !before.has(row.id))) {
        const predecessor = after.find(previous => previous.id === row.predecessorID);
        if (!predecessor || ["completed", "not-needed"].includes(predecessor.status)) await delivered(row.id);
      }
    };
    // Delivery with the calendar in reach, until no waiting change can run.
    const deliver = async (taskID: string, lane?: string) => {
      reach(lane, true);
      for (let pass = 0; pass < 8; pass++) {
        const open = (await rows(taskID)).filter(row => row.status === "pending" || row.status === "retry" || row.status === "unconfirmed");
        if (!open.length) break;
        await db.update(taskOutbox).set({ nextAttemptAt: sql`clock_timestamp()` }).where(inArray(taskOutbox.id, open.map(row => row.id)));
        let ran = false;
        for (const row of open) if (await deliverTaskOutbox(row.id)) ran = true;
        if (!ran) break;
      }
      reach(lane, false);
    };
    // Delivery of the first waiting change, whose write lands while its
    // response is lost.
    const deliverLosingResponse = async (taskID: string, lane: string) => {
      const first = (await rows(taskID)).find(row => row.status === "pending" || row.status === "retry");
      if (!first) return;
      reach(lane, true); losing.add(lane);
      await db.update(taskOutbox).set({ nextAttemptAt: sql`clock_timestamp()` }).where(eq(taskOutbox.id, first.id));
      try { await deliverTaskOutbox(first.id); } finally { reach(lane, false); losing.delete(lane); }
    };

    // The rule as the person sees it. Each change is sent against the version
    // of the calendar's item the task showed when it was made: the version of
    // the last pull the task took or of Musubi's own last write, or, behind a
    // change still waiting, that change's result (or its own base when it
    // ends without writing). A pull is held back from the task while a change
    // waits. A delete makes the changes before it unnecessary. A refused
    // change, and one found in conflict, stop the changes behind them until
    // the person discards them; a delete replaces them instead, against the
    // version the first of them was made against. A change whose response was
    // lost is read again: it completes when the calendar still holds what it
    // wrote; else it never wrote anything the person saw, so the change behind
    // it follows its base, and with no change behind it, it is a conflict.
    type Step = "E" | "R" | "D" | "C" | "P" | "A" | "S" | "L";
    type ModelRow = { kind: "E" | "R" | "D"; title: string; base: number | "follow"; status: "open" | "completed" | "not-needed" | "conflict" | "refused" | "cancelled"; result?: number; wrote?: number | null };
    // A CalDAV read takes the whole item; a Google or To Do read only the
    // fields changed since the version the task showed, so a local change a
    // repair no longer holds back stays until the calendar changes it.
    const model = (steps: readonly Step[], wholeRead = true) => {
      let version = 1, cal: { version: number; title: string } | null = { version, title: "Water" }, seen = version;
      const task = { title: "Water", deleted: false }, changes: ModelRow[] = [];
      // A repair of the access ends what was stopped before it: a pull is no
      // longer held back by it, and the next change replaces it.
      let repaired = 0;
      const waiting = () => changes.slice(repaired).some(row => row.status === "open" || row.status === "conflict" || row.status === "refused");
      const baseOf = (index: number): number | undefined => {
        const row = changes[index]!;
        if (row.base !== "follow") return row.base;
        const previous = changes[index - 1]!;
        return previous.status === "completed" ? previous.result : baseOf(index - 1);
      };
      steps.forEach((step, n) => {
        if (step === "E" || step === "R" || step === "D") {
          changes.slice(0, repaired).forEach(row => { if (row.status === "conflict" || row.status === "refused") row.status = "cancelled"; });
          const title = `Edit ${n}`, stop = changes.findIndex(row => row.status === "conflict" || row.status === "refused");
          if (step !== "D") task.title = title; else task.deleted = true;
          if (step === "D" && stop >= 0) {
            const base = baseOf(stop)!;
            changes.slice(stop).forEach(row => { row.status = "cancelled"; });
            changes.push({ kind: step, title, base, status: "open" });
          } else changes.push({ kind: step, title, base: waiting() ? "follow" : seen, status: step === "R" ? "refused" : "open" });
        } else if (step === "C") { if (cal) cal = { version: ++version, title: `Calendar ${n}` }; }
        else if (step === "P") { if (!waiting() && cal) { if (wholeRead || cal.version !== seen) task.title = cal.title; seen = cal.version; } }
        else if (step === "A") repaired = changes.length;
        else if (step === "S" || step === "L") {
          for (let index = 0; index < changes.length; index++) {
            const row = changes[index]!;
            if (row.status === "conflict" || row.status === "refused") break;
            if (row.status !== "open") continue;
            if (row.wrote !== undefined) {
              if (row.kind === "D" || cal?.version === row.wrote) { row.status = "completed"; if (row.kind === "E") row.result = seen = row.wrote!; continue; }
              if (task.deleted) { row.status = "not-needed"; continue; }
              row.status = "conflict"; break;
            }
            if (row.kind === "E" && task.deleted) { row.status = "not-needed"; if (step === "L") break; continue; }
            if (!cal || baseOf(index) !== cal.version) { row.status = "conflict"; break; }
            if (step === "L") {
              if (row.kind === "D") { cal = null; row.wrote = null; } else { cal = { version: ++version, title: row.title }; row.wrote = version; }
              break;
            }
            row.status = "completed";
            if (row.kind === "D") cal = null;
            else { cal = { version: ++version, title: row.title }; row.result = seen = version; }
          }
        }
      });
      return { cal, task, changes };
    };
    // Every order of up to four steps that can matter: a pull only after a
    // change in the calendar or a repair, a repair only when nothing waits,
    // delivery only when something waits, one lost response, one delete and
    // nothing after it in Musubi. Each runs on a task never delivered from Musubi and on one
    // whose first edit was delivered, and ends with delivery.
    const orders: Step[][] = [];
    const extend = (steps: Step[], depth: number) => {
      const order = [...steps, ...(steps[steps.length - 1] === "S" ? [] : ["S" as const])];
      if (steps.slice(steps.length - depth).some(step => step === "E" || step === "R" || step === "D") && !orders.some(known => known.join(" ") === order.join(" "))) orders.push(order);
      if (depth === 4) return;
      let deleted = false, changed = false, open = false, repaired = false, refused = false, lost = false;
      for (const step of steps) {
        if (step === "D") deleted = open = true; else if (step === "E" || step === "R") { open = true; refused ||= step === "R"; } else if (step === "S") open = false;
        else if (step === "L") lost = true;
        else if (step === "P") changed = false; else { changed = true; repaired ||= step === "A"; }
      }
      for (const step of ["E", "R", "D", "C", "P", "A", "S", "L"] as const) {
        if ((step === "E" || step === "R" || step === "D") && deleted || step === "R" && (refused || lost) || step === "P" && !changed || step === "A" && (open || repaired) ||
          (step === "S" || step === "L") && !open || step === "L" && (lost || refused)) continue;
        extend([...steps, step], depth + 1);
      }
    };
    for (const prefix of [[], ["E", "S"]] as Step[][]) extend(prefix, 0);
    const describe = (result: ReturnType<typeof model>) =>
      result.changes.map(row => `${row.kind === "D" ? "delete" : "edit"} ${row.status === "open" ? "waits" : row.status}`).join(", ");
    const table = orders.map(steps => `| ${steps.join(" ")} | ${describe(model(steps))} |`);
    const docPath = new URL("../../../../docs/testing/task-base-cases.md", import.meta.url);
    const raceMark = "\n## A calendar change during a write\n";
    const current = readFileSync(docPath, "utf8"), head = current.slice(0, current.indexOf("| Order |"));
    const written = `${head}| Order | End |\n| --- | --- |\n${table.join("\n")}\n`, raceDoc = current.includes(raceMark) ? current.slice(current.indexOf(raceMark)) : "";
    if (process.env.MUSUBI_WRITE_CASES === "1") writeFileSync(docPath, written + raceDoc);
    const doc = readFileSync(docPath, "utf8");
    assert.equal(doc.includes(raceMark) ? doc.slice(0, doc.indexOf(raceMark)) : doc, written, "docs/testing/task-base-cases.md is the table this run checks; regenerate it with MUSUBI_WRITE_CASES=1");

    const failures: string[] = [];
    const only = process.env.MUSUBI_CASES?.split(",");
    const runs = (Object.keys(providers) as Provider[]).flatMap(provider => orders.map(steps => ({ provider, steps, label: `${provider}: ${steps.join(" ")}` })))
      .filter(run => !only || only.some(filter => run.label.includes(filter)));
    const runOrder = async ({ provider, steps, label }: (typeof runs)[number], index: number) => {
      let lane: string | undefined;
      try {
        const seeded = await seed(provider), expected = model(steps, provider === "caldav");
        lane = seeded.calendarID;
        for (const [n, step] of steps.entries()) {
          if (step === "E" || step === "R") await local(seeded.taskID, "PATCH", `/api/v1/task-mutations/${seeded.taskID}`, { patch: { title: `Edit ${n}` }, expectedRevision: await revision(seeded.taskID) }, lane);
          // The calendar refuses it, as a repetition it cannot store: by
          // hand, since Google's and To Do's writers never refuse.
          if (step === "E") continue;
          if (step === "R") await db.update(taskOutbox).set({ status: "blocked", errorCode: "task-recurrence-projection-unsupported" })
            .where(eq(taskOutbox.id, (await rows(seeded.taskID)).slice(-1)[0]!.id));
          else if (step === "D") await local(seeded.taskID, "DELETE", `/api/v1/task-mutations/${seeded.taskID}`, { expectedRevision: await revision(seeded.taskID) }, lane);
          else if (step === "C") { if (items.has(seeded.path)) changeRemotely(seeded, `Calendar ${n}`); }
          else if (step === "P") await pull(seeded);
          else if (step === "A") await repair(seeded, index % 2 === 0);
          else if (step === "L") await deliverLosingResponse(seeded.taskID, lane);
          else await deliver(seeded.taskID, lane);
        }
        const changes = await rows(seeded.taskID);
        assert.equal(changes.map(row => `${row.action === "delete" ? "delete" : "edit"} ${row.status === "blocked" ? "refused" : settled.includes(row.status) || row.status === "conflict" ? row.status : "waits"}`).join(", "),
          describe(expected), "how each change ended");
        assert.deepEqual(native(seeded), expected.cal && { title: expected.cal.title, completed: false }, "the calendar");
        const [task] = await db.select().from(tasks).where(eq(tasks.id, seeded.taskID));
        assert.deepEqual([task!.title, task!.deletedAt !== null], [expected.task.deleted ? task!.title : expected.task.title, expected.task.deleted], "the task");
        if (expected.changes.some(row => row.status === "open")) return;
        // A refused change or a conflict: the person discards it and the task
        // takes what the calendar holds, a deleted task included.
        if (expected.changes.some(row => row.status === "conflict" || row.status === "refused")) {
          const status = await (await fetch(`${apiOrigin}/api/v1/tasks/${seeded.taskID}/delivery`, { headers })).json() as TaskDelivery;
          const [target] = status.targets;
          assert.ok(target && taskDeliveryCanDiscard(target), "a stopped change can be discarded");
          reach(lane, true);
          const discarded = await fetch(`${apiOrigin}/discard/${seeded.taskID}/${target.operationId}`,
            { method: "POST", headers, body: JSON.stringify({ expectedRevision: status.localRevision }) });
          assert.equal(discarded.status, 200, `discard: ${await discarded.clone().text()}`);
          const [kept] = await db.select().from(tasks).where(eq(tasks.id, seeded.taskID));
          assert.deepEqual([kept!.title, kept!.deletedAt], [expected.cal!.title, null], "the task after a discard");
        }
        // Nothing waits: Musubi holds what the calendar holds, also after one more pull.
        await pull(seeded);
        const [after] = await db.select().from(tasks).where(eq(tasks.id, seeded.taskID));
        const [mapping] = await db.select().from(externalTasks).where(eq(externalTasks.taskID, seeded.taskID));
        const gone = expected.task.deleted && !expected.changes.some(row => row.status === "conflict" || row.status === "refused");
        assert.deepEqual([after!.title, after!.deletedAt !== null], [gone ? after!.title : expected.cal!.title, gone], "the task after one more pull");
        assert.equal(mapping?.etag ?? null, items.get(seeded.path)?.etag ?? null, "the stored version after one more pull");
        assert.equal((await rows(seeded.taskID)).filter(row => !settled.includes(row.status)).length, 0, "nothing waits after one more pull");
      } catch (error) { failures.push(`${label}: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}${error instanceof assert.AssertionError ? ` ${JSON.stringify(error.actual)} != ${JSON.stringify(error.expected)}` : ""}`); }
      finally { if (lane) { offline.delete(lane); losing.delete(lane); } }
    };
    // A delivery that runs tells the owner with external_sync, and the waits
    // take that event as their signal. Checked alone, before them, so that a
    // delivery sending nothing fails here instead of leaving a wait hanging:
    // with nothing beside it, the events between two marks are its own.
    {
      const home = await seed("caldav"), calendarID = randomUUID(), p = providers.caldav;
      await db.insert(calendars).values({ id: calendarID, creatorID: owner, name: "linked", color: "#112233" });
      await db.insert(calendarMembers).values({ calendarID, userID: owner, role: "owner" });
      await db.insert(externalCalendars).values({ calendarID, provider: "caldav", userID: owner, accountID: p.accountID, externalCalendarID: p.collection(calendarID), supportsEvents: false, supportsTasks: true });
      await linkTask(home.taskID, calendarID, { actorID: owner, mutationID: randomUUID(), expectedRevision: 1 });
      const created = (await rows(home.taskID)).find(row => row.calendarID === calendarID && row.status === "pending");
      assert.ok(created, "the link queues a change");
      const before = await syncsSoFar();
      assert.ok(await deliverTaskOutbox(created.id), "the delivery runs");
      assert.ok(await syncsSoFar() > before, "a delivery sends external_sync");
    }
    // Eight orders at a time, in the order of the table.
    let nextRun = 0;
    await Promise.all(Array.from({ length: 8 }, async () => { while (nextRun < runs.length) { const index = nextRun++; await runOrder(runs[index]!, index); } }));
    // A linked CalDAV calendar beside each home. It only copies the home and
    // the task never shows its pulls, so a change in the linked copy that
    // Musubi has read is written over, and one it has not read stops the
    // change there until a pull reads it; the change is then sent again
    // against that read. Its own deletes and creates count as the home's do.
    const link = async (home: Seeded): Promise<Seeded> => {
      const p = providers.caldav, calendarID = randomUUID(), externalCalendarID = p.collection(calendarID);
      const externalTaskID = p.externalTaskID(calendarID, home.taskID), path = p.path(calendarID, home.taskID), etag = next(true);
      store("caldav", path, p.render(home.taskID, { title: "Water", completed: false }), etag);
      await db.insert(calendars).values({ id: calendarID, creatorID: owner, name: "linked", color: "#112233" });
      await db.insert(calendarMembers).values({ calendarID, userID: owner, role: "owner" });
      const [source] = await db.insert(externalCalendars).values({ calendarID, provider: "caldav", userID: owner, accountID: p.accountID, externalCalendarID, supportsEvents: false, supportsTasks: true }).returning();
      await db.insert(calendarTasks).values({ taskID: home.taskID, calendarID });
      await db.insert(externalTasks).values({ taskID: home.taskID, calendarID, provider: "caldav", externalCalendarID, externalTaskID, etag, icalUid: home.taskID, accountID: p.accountID,
        externalCalendarLinkID: source!.id, providerAccessRevision: source!.providerAccessRevision, projectionBaseline: p.read(externalTaskID, items.get(path)!.body, etag).projection, acceptedRevision: 1 });
      return { provider: "caldav", taskID: home.taskID, calendarID, externalTaskID, path, source: source! };
    };
    const edit = async (taskID: string, title: string) => local(taskID, "PATCH", `/api/v1/task-mutations/${taskID}`, { patch: { title }, expectedRevision: await revision(taskID) });
    // Changed again after the cleanup, also as rows saved before a change
    // named the version the task showed: those read their base from the last
    // written row, however far below it the history was deleted.
    for (const provider of Object.keys(providers) as Provider[]) for (const shown of [true, false]) {
      const seeded = await seed(provider), days = (value: number) => new Date(Date.UTC(1990, 0, value));
      const change = async (title: string) => {
        await edit(seeded.taskID, title);
        if (!shown) await db.update(taskOutbox).set({ payload: sql`${taskOutbox.payload} - 'shownBase'` }).where(eq(taskOutbox.taskID, seeded.taskID));
        await deliver(seeded.taskID);
        const [row] = (await rows(seeded.taskID)).slice(-1) as [typeof taskOutbox.$inferSelect];
        assert.deepEqual([row.status, row.errorCode, native(seeded)?.title], ["completed", null, title], `${provider}, shown ${shown}: ${title}`);
        await db.update(taskOutbox).set({ updatedAt: days(row.revision) }).where(eq(taskOutbox.id, row.id));
        return row;
      };
      for (let week = 0; week < 5; week++) {
        const row = await change(`Week ${week}`);
        await purgeFinishedRecords(days(row.revision));
        assert.ok((await rows(seeded.taskID)).length <= 2, "only the last written row stays below the newest");
      }
      await purgeFinishedRecords(days(31)); assert.deepEqual(await rows(seeded.taskID), []);
      await change("After everything");
    }
    const linkedEnd = async (seeded: Seeded, linked: Seeded) => {
      const all = await rows(seeded.taskID);
      return [seeded, linked].map(target => all.filter(row => row.calendarID === target.calendarID).map(row => `${row.action} ${row.status}`).join(", "));
    };
    const linkedCases: [string, (home: Seeded, linked: Seeded) => Promise<void>][] = [
      // F1: the home conflicts on a delete, the linked copy is deleted, and a
      // discard brings both back; a later change in the linked copy is read.
      ["discarded delete, then a change in the linked copy", async (home, linked) => {
        changeRemotely(home, "Calendar");
        await local(home.taskID, "DELETE", `/api/v1/task-mutations/${home.taskID}`, { expectedRevision: await revision(home.taskID) });
        await deliver(home.taskID);
        assert.deepEqual(await linkedEnd(home, linked), ["delete conflict", "delete completed"]);
        assert.equal(native(linked), null, "the linked copy is deleted");
        const status = await (await fetch(`${apiOrigin}/api/v1/tasks/${home.taskID}/delivery`, { headers })).json() as TaskDelivery;
        const target = status.targets.find(candidate => candidate.calendarId === home.calendarID)!;
        online = true;
        const before = new Set((await rows(home.taskID)).map(row => row.id));
        const discarded = await fetch(`${apiOrigin}/discard/${home.taskID}/${target.operationId}`, { method: "POST", headers, body: JSON.stringify({ expectedRevision: status.localRevision }) });
        assert.equal(discarded.status, 200, `discard: ${await discarded.clone().text()}`);
        // The discard delivers what it queued for the linked calendar.
        for (const row of await rows(home.taskID)) if (!before.has(row.id)) await delivered(row.id);
        assert.deepEqual(native(linked), { title: "Calendar", completed: false }, "the linked copy comes back as the home has it");
        changeRemotely(linked, "Linked");
        await pull(linked);
        await edit(home.taskID, "Edit");
        await deliver(home.taskID);
      }],
      // F2: a change in the linked copy that Musubi has not read stops the
      // edit there; the next edit replaces it, and a pull sends it again.
      ["unread change in the linked copy, two edits, then a pull", async (home, linked) => {
        changeRemotely(linked, "Linked");
        await edit(home.taskID, "First");
        await deliver(home.taskID);
        assert.deepEqual(await linkedEnd(home, linked), ["update completed", "update conflict"]);
        await edit(home.taskID, "Edit");
        await deliver(home.taskID);
        assert.deepEqual(await linkedEnd(home, linked), ["update completed, update completed", "update cancelled, update conflict"]);
        await pull(linked);
        await deliver(home.taskID);
      }],
      ["unread change in the linked copy, then a delete and a pull", async (home, linked) => {
        changeRemotely(linked, "Linked");
        await edit(home.taskID, "Edit");
        await deliver(home.taskID);
        await local(home.taskID, "DELETE", `/api/v1/task-mutations/${home.taskID}`, { expectedRevision: await revision(home.taskID) });
        await deliver(home.taskID);
        assert.deepEqual(await linkedEnd(home, linked), ["update completed, delete completed", "update cancelled, delete conflict"]);
        await pull(linked);
        await deliver(home.taskID);
        assert.equal(native(linked), null, "the linked copy is deleted");
      }],
    ];
    for (const provider of Object.keys(providers) as Provider[]) for (const [name, run] of linkedCases) {
      const label = `linked ${provider}: ${name}`;
      if (only && !only.some(filter => label.includes(filter))) continue;
      try {
        const home = await seed(provider), linked = await link(home);
        await run(home, linked);
        const [task] = await db.select().from(tasks).where(eq(tasks.id, home.taskID));
        assert.equal((await rows(home.taskID)).filter(row => !settled.includes(row.status)).length, 0, "nothing waits");
        if (!task!.deletedAt) assert.deepEqual([native(home)?.title, native(linked)?.title], [task!.title, task!.title], "both calendars hold the task");
        await pull(linked);
        assert.equal((await db.select().from(externalTasks).where(eq(externalTasks.calendarID, linked.calendarID)))[0]?.etag ?? null, items.get(linked.path)?.etag ?? null, "the linked copy is read");
      } catch (error) { failures.push(`${label}: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}${error instanceof assert.AssertionError ? ` ${JSON.stringify(error.actual)} != ${JSON.stringify(error.expected)}` : ""}`); }
      finally { online = true; }
    }
    // A change written and answered whose acknowledgement is never stored:
    // the acknowledgement waits on the stored version, which another session holds,
    // and the attempt's deadline ends it. The change keeps the reference of
    // its write and is read again on its next attempt.
    const deadlineMs = 123_457;
    const deliverCuttingAck = async (target: Seeded) => {
      const first = (await rows(target.taskID)).find(row => row.calendarID === target.calendarID && (row.status === "pending" || row.status === "retry"));
      assert.ok(first, "a change waits to be written");
      await db.update(taskOutbox).set({ nextAttemptAt: sql`clock_timestamp()` }).where(eq(taskOutbox.id, first.id));
      let expire: (() => void) | undefined;
      const originalTimer = globalThis.setTimeout;
      const timer = mock.method(globalThis, "setTimeout", (callback: (...args: any[]) => void, delay?: number, ...args: any[]) => {
        if (delay === deadlineMs) { expire = () => callback(...args); return originalTimer(callback, 60_000, ...args); }
        return originalTimer(callback, delay, ...args);
      });
      const lock = await db.$client.connect();
      let attempt: ReturnType<typeof attemptTaskOutbox> | undefined;
      online = true;
      try {
        await lock.query("BEGIN"); await lock.query("SELECT id FROM external_tasks WHERE task_id=$1 AND calendar_id=$2 FOR UPDATE", [target.taskID, target.calendarID]);
        attempt = attemptTaskOutbox(first.id, getAdapter, { timeoutMs: deadlineMs });
        let waiting = false;
        for (let i = 0; i < 1000 && !waiting; i++) {
          waiting = !!(await db.execute(sql`select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and query ilike '%"external_tasks"%'`)).rows.length;
          if (!waiting) await pause(10);
        }
        assert.ok(waiting && expire, "the acknowledgement waits on the stored version");
        expire!(); await lock.query("COMMIT");
        const ended = await attempt;
        assert.deepEqual([ended?.status, !!ended?.resultRef], ["unconfirmed", true], "the write landed without its acknowledgement");
      } finally { await lock.query("ROLLBACK").catch(() => undefined); lock.release(); timer.mock.restore(); await attempt?.catch(() => undefined); online = false; }
    };
    const discard = async (seeded: Seeded) => {
      const status = await (await fetch(`${apiOrigin}/api/v1/tasks/${seeded.taskID}/delivery`, { headers })).json() as TaskDelivery;
      const target = status.targets.find(candidate => candidate.calendarId === seeded.calendarID);
      assert.ok(target && taskDeliveryCanDiscard(target), "the conflict can be discarded");
      online = true;
      const discarded = await fetch(`${apiOrigin}/discard/${seeded.taskID}/${target.operationId}`, { method: "POST", headers, body: JSON.stringify({ expectedRevision: status.localRevision }) });
      assert.equal(discarded.status, 200, `discard: ${await discarded.clone().text()}`);
    };
    const remove = async (taskID: string) => local(taskID, "DELETE", `/api/v1/task-mutations/${taskID}`, { expectedRevision: await revision(taskID) });
    // No conflict keeps the reference of a write: the calendar holds nothing
    // of it any more, and the discard, the next change and a linked resend
    // all wait on such a reference.
    const noWrittenConflict = async (taskID: string) => assert.deepEqual((await rows(taskID)).filter(row => row.status === "conflict" && !row.uncertain && (row.resultRef || row.remoteSnapshot)).map(row => row.action), [],
      "a conflict keeps no written result");
    const ackCases: [string, (home: Seeded) => Promise<void>][] = [
      // The reviewer's order: written, overwritten in the calendar and
      // pulled before the acknowledgement, then edited again.
      ["edit written without its acknowledgement, calendar change, pull, edit", async home => {
        await edit(home.taskID, "First"); await deliverCuttingAck(home);
        changeRemotely(home, "Calendar"); await pull(home);
        await edit(home.taskID, "Second"); await deliver(home.taskID); await noWrittenConflict(home.taskID);
        assert.deepEqual((await rows(home.taskID)).map(row => `${row.action} ${row.status}`), ["update conflict", "update pending"]);
        await discard(home);
        assert.equal((await db.select().from(tasks).where(eq(tasks.id, home.taskID)))[0]!.title, "Calendar", "the discard takes the calendar's version");
        await edit(home.taskID, "Third"); await deliver(home.taskID);
        assert.deepEqual(native(home), { title: "Third", completed: false });
      }],
      ["edit written without its acknowledgement, calendar change, pull, delete", async home => {
        await edit(home.taskID, "First"); await deliverCuttingAck(home);
        changeRemotely(home, "Calendar"); await pull(home);
        await remove(home.taskID); await deliver(home.taskID); await noWrittenConflict(home.taskID);
        if ((await rows(home.taskID)).some(row => row.status === "conflict")) { await discard(home); await remove(home.taskID); await deliver(home.taskID); }
        assert.equal(native(home), null, "the delete reaches the calendar");
      }],
      // A delete written without its acknowledgement, while the calendar
      // creates the item again: the read finds a version nobody saw.
      ["delete written without its acknowledgement, calendar recreates it, pull", async home => {
        await remove(home.taskID); await deliverCuttingAck(home);
        changeRemotely(home, "Calendar"); await pull(home);
        await deliver(home.taskID); await noWrittenConflict(home.taskID);
        assert.deepEqual((await rows(home.taskID)).map(row => `${row.action} ${row.status}`), ["delete conflict"]);
        await discard(home);
        const [task] = await db.select().from(tasks).where(eq(tasks.id, home.taskID));
        assert.deepEqual([task!.title, task!.deletedAt], ["Calendar", null], "the discard brings the task back as the calendar holds it");
      }],
    ];
    // The same at a linked calendar: its conflict is sent again after the
    // next pull of the linked copy.
    ackCases.push(["linked edit written without its acknowledgement, linked change, pull", async home => {
      const linked = await link(home);
      await edit(home.taskID, "First"); await deliverCuttingAck(linked);
      changeRemotely(linked, "Linked"); await pull(linked);
      await deliver(home.taskID); await noWrittenConflict(home.taskID);
      assert.deepEqual(await linkedEnd(home, linked), ["update completed", "update conflict"]);
      await pull(linked); await deliver(home.taskID);
      assert.deepEqual([native(home)?.title, native(linked)?.title], ["First", "First"], "both calendars hold the task");
    }]);
    for (const provider of Object.keys(providers) as Provider[]) for (const [name, run] of ackCases) {
      const label = `ack ${provider}: ${name}`;
      if (only && !only.some(filter => label.includes(filter))) continue;
      try {
        const home = await seed(provider);
        await run(home);
        await deliver(home.taskID);
        const [task] = await db.select().from(tasks).where(eq(tasks.id, home.taskID));
        assert.equal((await rows(home.taskID)).filter(row => !settled.includes(row.status)).length, 0, "nothing waits");
        if (!task!.deletedAt) assert.equal(native(home)?.title, task!.title, "the calendar holds the task");
      } catch (error) { failures.push(`${label}: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}${error instanceof assert.AssertionError ? ` ${JSON.stringify(error.actual)} != ${JSON.stringify(error.expected)}` : ""}`); }
      finally { online = true; }
    }
    // The calendar changes its item (the title, another field, a deletion, a
    // move to a list Musubi does not hold), and a pull reads that, between a
    // write of an edit and its read back, or between the read back and its
    // acknowledgement; at the home or at a linked calendar; then the person
    // edits, deletes or does nothing. In every row nothing the person has not
    // seen is written over, and every end is done or has a way out: a later
    // delivery, a pull, or a discard. A further edit then reaches the calendars.
    const raceRows: string[] = [];
    for (const provider of Object.keys(providers) as Provider[])
      for (const change of ["title", "field", "deletion", "move"] as const) for (const cut of ["write", "read back"] as const)
        for (const where of ["home", "linked"] as const) for (const then of ["edit", "delete", "nothing"] as const) {
          const label = `race ${provider}: ${change} after the ${cut} at the ${where}, then ${then}`;
          if (only && !only.some(filter => label.includes(filter))) continue;
          const path: string[] = [];
          try {
            const home = await seed(provider), linked = await link(home), target = where === "home" ? home : linked;
            const moved = `${target.path}.moved`;
            const showsChange = async () => {
              const [task] = await db.select().from(tasks).where(eq(tasks.id, home.taskID));
              return change === "title" ? task!.title === "Calendar" : change === "field" ? task!.status === "completed" : !!task!.deletedAt;
            };
            duringWrite = { path: target.path, staleRead: cut === "read back", run: async () => {
              const p = providers[target.provider], item = native(target)!;
              if (change === "title" || change === "field") {
                store(target.provider, target.path, p.render(target.taskID, change === "title" ? { title: "Calendar", completed: item.completed } : { title: item.title, completed: true }), next(p.quoted));
                await pull(target);
              } else {
                if (change === "move") items.set(moved, items.get(target.path)!);
                items.delete(target.path);
                await deleteExternalTask(target.provider, target.calendarID, target.externalTaskID, undefined, await scopeOf(target));
              }
            } };
            await edit(home.taskID, "First"); await deliver(home.taskID);
            assert.equal(duringWrite, undefined, "the calendar changed during the write");
            await noWrittenConflict(home.taskID);
            // A later edit by a person who saw the calendar's change may write over it.
            let seenEdit: string | undefined;
            if (then === "edit") { const seen = await showsChange(); await edit(home.taskID, seen ? "Seen" : "Second"); if (seen) seenEdit = "Seen"; await deliver(home.taskID); }
            else if (then === "delete") { await remove(home.taskID); await deliver(home.taskID); }
            const open = async () => (await rows(home.taskID)).filter(row => !settled.includes(row.status));
            const shown = async () => (await rows(home.taskID)).map(row => `${row.calendarID === home.calendarID ? "home" : "linked"} ${row.action} ${row.status}/${row.errorCode}${row.uncertain ? " uncertain" : ""}${row.resultRef ? " result" : ""}`).join(", ");
            // Delivery, then a pull of both calendars, then a discard, until nothing waits.
            const settle = async () => {
              for (let round = 0; round < 4 && (await open()).length; round++) {
                await deliver(home.taskID); await noWrittenConflict(home.taskID);
                if (!(await open()).length) { path.push("delivery"); break; }
                for (const seeded of [home, linked]) if (items.has(seeded.path)) await pull(seeded); else await deleteExternalTask(seeded.provider, seeded.calendarID, seeded.externalTaskID, undefined, await scopeOf(seeded));
                await deliver(home.taskID);
                if (!(await open()).length) { path.push("pull"); break; }
                const status = await (await fetch(`${apiOrigin}/api/v1/tasks/${home.taskID}/delivery`, { headers })).json() as TaskDelivery;
                const stopped = status.targets.find(candidate => taskDeliveryCanDiscard(candidate));
                assert.ok(stopped, `a way out: ${await shown()}`);
                path.push(`discard at the ${stopped.calendarId === home.calendarID ? "home" : "linked"}`);
                const before = new Set((await rows(home.taskID)).map(row => row.id));
                online = true;
                const discarded = await fetch(`${apiOrigin}/discard/${home.taskID}/${stopped.operationId}`, { method: "POST", headers, body: JSON.stringify({ expectedRevision: status.localRevision }) });
                assert.equal(discarded.status, 200, `discard: ${await discarded.clone().text()}`);
                for (const row of await rows(home.taskID)) if (!before.has(row.id)) await delivered(row.id);
              }
            };
            await settle();
            const ended = (await rows(home.taskID)).map(row => `${row.calendarID === home.calendarID ? "home" : "linked"} ${row.action} ${row.status}`);
            assert.equal((await open()).length, 0, `every end is done or has a way out: ${ended.join(", ")}`);
            // Nothing unseen is written over.
            const at = native(target);
            if (change === "title") assert.ok(where === "linked" || [ "Calendar", seenEdit ].includes(at?.title ?? "Calendar"), `the calendar's title stays: ${at?.title}`);
            if (change === "field") assert.ok(where === "linked" || !at || at.completed, "the calendar's completion stays");
            if (change === "deletion" || change === "move") assert.equal(at, null, "the deleted item is not written again");
            if (change === "move") assert.ok(items.has(moved), "the moved item is left alone");
            // A further edit continues from there.
            const [task] = await db.select().from(tasks).where(eq(tasks.id, home.taskID));
            if (!task!.deletedAt) {
              path.push("further edit"); await edit(home.taskID, "Last"); await deliver(home.taskID); await settle();
              assert.equal((await open()).length, 0, `a further edit ends: ${await shown()}`);
              const [last] = await db.select().from(tasks).where(eq(tasks.id, home.taskID));
              for (const seeded of [home, linked]) if (native(seeded)) assert.deepEqual(native(seeded), { title: "Last", completed: last!.status === "completed" }, `the further edit reaches the ${seeded === home ? "home" : "linked"} calendar`);
              if (change === "field" && where === "home" && native(home)) assert.equal(native(home)!.completed, true, "the further edit keeps the calendar's completion");
            }
            const [end] = await db.select().from(tasks).where(eq(tasks.id, home.taskID));
            raceRows.push(`| ${change} | ${cut} | ${where} | ${then} | ${provider} | ${[...path, ...end!.deletedAt ? ["task deleted"] : []].join(", ") || "nothing"} |`);
          } catch (error) { failures.push(`${label}: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}${error instanceof assert.AssertionError ? ` ${JSON.stringify(error.actual)} != ${JSON.stringify(error.expected)}` : ""}`); }
          finally { online = true; duringWrite = undefined; staleRead = undefined; }
        }
    const raceWritten = `${raceMark}\nGenerated by the same run. The calendar changes its item, and a pull reads that, between a write of an edit and its read back (write), or between the read back and the acknowledgement (read back), at the home or at a linked CalDAV calendar; then the person edits, deletes or does nothing. In every row nothing the person has not seen is written over (at the home; a linked calendar only copies the home), a deleted or moved item is never written again, every end is done or has a way out, and a further edit reaches the calendars. The end lists the ways out the run took, in order.\n\n| Calendar change | After the | At the | Then | Provider | Way out |\n| --- | --- | --- | --- | --- | --- |\n${raceRows.join("\n")}\n`;
    if (only) console.log(raceRows.join("\n"));
    if (!only && !failures.length) {
      if (process.env.MUSUBI_WRITE_CASES === "1") writeFileSync(docPath, written + raceWritten);
      assert.equal(readFileSync(docPath, "utf8"), written + raceWritten, "docs/testing/task-base-cases.md holds the race table this run gives; regenerate it with MUSUBI_WRITE_CASES=1");
    }
    assert.deepEqual(failures.slice(0, 40), [], `${failures.length} order(s) failed`);
    console.log("task base cases integration test: OK");
  } finally {
    await reader.cancel().catch(() => undefined);
    globalThis.fetch = originalFetch;
    api.closeAllConnections(); server.closeAllConnections();
    await new Promise(resolve => api.close(resolve)); await new Promise(resolve => server.close(resolve));
  }
}

main().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
