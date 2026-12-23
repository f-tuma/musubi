import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import express from "express";
import { asc, eq } from "drizzle-orm";
import { CLIENT_VERSION_HEADER, PRODUCT_VERSION, TaskSchema } from "@musubi/types";
import { db, user, account as authAccount, CALENDAR_SCOPE, TASK_SCOPE, calendars, calendarMembers, calendarTasks, tasks, externalCalendars, externalTasks, taskOutbox,
  saveCaldavAccount, replaceMemberToken, upsertExternalTask } from "@musubi/db";
import { issueMemberToken } from "../federation_tokens";
import { registerTaskRoutes } from "../task_routes";
import { requireAuth } from "../middleware/require_auth";
import { middlewareErrorHandler } from "../middleware/error_handler";
import { handlerStream } from "../handlers/stream";
import { icalToNormalizedTask } from "./adapters/caldav";
import { toGoogleTask, toNormalizedGoogleTask } from "./adapters/google";
import { toGraphTask, toNormalizedMicrosoftTask } from "./adapters/microsoft";
import { canonicalTaskProjection } from "./task_write";
import { encryptSecret } from "./crypto";

// A task edited in Musubi and delivered, then changed in the calendar and
// pulled (once or twice), then changed again in Musubi: the second change is
// written against the pulled version, over HTTP through the task API, for a
// CalDAV, a Google Tasks and a Microsoft To Do home.
async function main() {
  assert.equal(process.env.ENVIRONMENT, "test", "Use a disposable test database");
  const owner = `task-base-after-pull-${randomUUID()}`;
  // Native items by path. Every write checks If-Match and mints a new version.
  const items = new Map<string, { body: string; etag: string }>();
  let versions = 0;
  const xmlEscape = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const next = (quoted: boolean) => quoted ? `"v${++versions}"` : `W/"v${++versions}"`;
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url!, "http://fixture.test"), method = req.method!;
      let body = ""; for await (const chunk of req) body += chunk;
      const json = (status: number, value: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
      const xml = (href: string, props: string) => { res.writeHead(207, { "content-type": "application/xml" }); res.end(`<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:response><d:href>${xmlEscape(href)}</d:href><d:propstat><d:prop>${props}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`); };
      if (method === "PROPFIND") return xml(url.pathname, body.includes("current-user-principal") ? "<d:current-user-principal><d:href>/dav/principal/</d:href></d:current-user-principal>"
        : body.includes("calendar-home-set") ? "<c:calendar-home-set><d:href>/dav/home/</d:href></c:calendar-home-set>"
        : body.includes("current-user-privilege-set") ? "<d:current-user-privilege-set><d:privilege><d:all/></d:privilege></d:current-user-privilege-set>"
        : "<d:resourcetype><d:collection/><c:calendar/></d:resourcetype>");
      if (method === "REPORT") {
        const href = new URL(/<(?:\w+:)?href[^>]*>([^<]+)<\/(?:\w+:)?href>/.exec(body)![1]!, "http://fixture.test").pathname, item = items.get(href)!;
        return xml(href, `<d:getetag>${xmlEscape(item.etag)}</d:getetag><c:calendar-data>${xmlEscape(item.body)}</c:calendar-data>`);
      }
      const list = /^\/(?:tasks\/v1\/users\/@me\/lists|graph\/me\/todo\/lists)\/([^/]+)$/.exec(url.pathname);
      if (list && method === "GET") return json(200, { id: decodeURIComponent(list[1]!), isOwner: true });
      const dav = url.pathname.startsWith("/dav/"), item = items.get(url.pathname);
      if (method === "GET") {
        if (!item) { res.writeHead(404); return res.end(); }
        if (dav) { res.writeHead(200, { "content-type": "text/calendar", etag: item.etag }); return res.end(item.body); }
        return json(200, JSON.parse(item.body));
      }
      if (!item && method !== "PUT") { res.writeHead(404); return res.end(); }
      if ((req.headers["if-match"] ?? null) !== (item?.etag ?? null)) { res.writeHead(412); return res.end(); }
      if (method === "DELETE") { items.delete(url.pathname); res.writeHead(204); return res.end(); }
      if (dav) {
        assert.equal(method, "PUT"); const etag = next(true); items.set(url.pathname, { body, etag });
        res.writeHead(204, { etag }); return res.end();
      }
      assert.equal(method, "PATCH");
      const google = url.pathname.startsWith("/tasks/v1/"), etag = next(google);
      const merged = { ...JSON.parse(item!.body), ...JSON.parse(body), ...(google ? { etag } : { "@odata.etag": etag }) };
      items.set(url.pathname, { body: JSON.stringify(merged), etag }); return json(200, merged);
    } catch (error) { res.writeHead(500); res.end(String(error)); }
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const app = express(); app.use(express.json()); registerTaskRoutes(app);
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
  // The handler's delivery ends with an external_sync event to the owner.
  const delivered = async () => {
    for (;;) {
      const end = buffered.indexOf("\n\n");
      if (end >= 0) {
        const data = /^data: (.*)$/m.exec(buffered.slice(0, end))?.[1]; buffered = buffered.slice(end + 2);
        if (data && JSON.parse(data).type === "external_sync") return;
        continue;
      }
      const { value, done } = await reader.read();
      if (done) throw new Error("The event stream closed.");
      buffered += decoder.decode(value, { stream: true });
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
    const call = async (taskID: string, method: string, path: string, body: unknown) => {
      const before = (await rows(taskID)).length;
      const response = await fetch(apiOrigin + path, { method, headers, body: JSON.stringify(body) });
      assert.ok(response.status < 300, `${method} ${path}: ${response.status} ${await response.clone().text()}`);
      for (let n = (await rows(taskID)).length - before; n > 0; n--) await delivered();
    };
    const patch = async (taskID: string, value: Record<string, unknown>) =>
      call(taskID, "PATCH", `/api/v1/task-mutations/${taskID}`, { patch: value, expectedRevision: await revision(taskID) });
    const remove = async (taskID: string) => call(taskID, "DELETE", `/api/v1/task-mutations/${taskID}`, { expectedRevision: await revision(taskID) });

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
    // A change made in the calendar, then a pull of it as the sync engine applies it.
    const changeRemotely = async (seeded: Seeded, native: Native) => {
      const p = providers[seeded.provider], etag = next(p.quoted), body = p.render(seeded.taskID, native);
      store(seeded.provider, seeded.path, body, etag);
      const { task, icalUid, projection } = p.read(seeded.externalTaskID, items.get(seeded.path)!.body, etag);
      const values = { title: task.title, description: task.description, status: task.status, start: task.start, due: task.due, isAllDay: task.isAllDay, completedAt: task.completedAt,
        percentComplete: task.percentComplete, priority: task.priority, recurrence: task.recurrence, relatedTo: task.relatedTo, sequence: task.sequence, url: task.url };
      assert.equal(await upsertExternalTask(seeded.provider, owner, seeded.calendarID, seeded.source.externalCalendarID, seeded.externalTaskID, values, etag, icalUid, undefined,
        { sourceID: seeded.source.id, accountID: seeded.source.accountID, providerAccessRevision: seeded.source.providerAccessRevision }, projection), true);
      assert.equal((await db.select().from(tasks).where(eq(tasks.id, seeded.taskID)))[0]!.title, native.title, "the pull is applied");
    };
    const native = (seeded: Seeded) => {
      const item = items.get(seeded.path);
      if (!item) return null;
      if (seeded.provider !== "caldav") { const value = JSON.parse(item.body); return { title: value.title as string, completed: value.status === "completed" }; }
      return { title: /^SUMMARY:(.*)$/m.exec(item.body)![1]!, completed: /^STATUS:COMPLETED$/m.test(item.body) };
    };

    for (const provider of Object.keys(providers) as Provider[]) for (const pulls of [1, 2]) for (const second of ["title", "complete", "delete"] as const) {
      const label = `${provider}, ${pulls} pull(s), then ${second}`;
      const seeded = await seed(provider);
      await patch(seeded.taskID, { title: "Mine" });
      assert.deepEqual(native(seeded), { title: "Mine", completed: false }, label);
      for (let n = 1; n <= pulls; n++) await changeRemotely(seeded, { title: `Remote ${n}`, completed: false });
      if (second === "title") await patch(seeded.taskID, { title: "Mine again" });
      else if (second === "complete") await patch(seeded.taskID, { status: "completed" });
      else await remove(seeded.taskID);
      const last = (await rows(seeded.taskID)).pop()!;
      assert.deepEqual([last.action, last.status, last.errorCode], [second === "delete" ? "delete" : "update", "completed", null], label);
      assert.deepEqual(native(seeded), second === "title" ? { title: "Mine again", completed: false }
        : second === "complete" ? { title: `Remote ${pulls}`, completed: true } : null, label);
      // Musubi keeps what it wrote, and its mapping holds the version it wrote.
      const [task] = await db.select().from(tasks).where(eq(tasks.id, seeded.taskID));
      const [mapping] = await db.select().from(externalTasks).where(eq(externalTasks.taskID, seeded.taskID));
      if (second === "delete") { assert.ok(task!.deletedAt, label); assert.equal(mapping, undefined, label); }
      else {
        assert.deepEqual([task!.title, task!.status, task!.deletedAt], [second === "title" ? "Mine again" : `Remote ${pulls}`, second === "complete" ? "completed" : "needs-action", null], label);
        assert.equal(mapping!.etag, items.get(seeded.path)!.etag, label);
      }
    }
    console.log("task base after pull integration test: OK");
  } finally {
    await reader.cancel().catch(() => undefined);
    globalThis.fetch = originalFetch;
    api.closeAllConnections(); server.closeAllConnections();
    await new Promise(resolve => api.close(resolve)); await new Promise(resolve => server.close(resolve));
  }
}

main().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
