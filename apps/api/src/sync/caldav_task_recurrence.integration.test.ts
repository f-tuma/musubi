import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import express from "express";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { CLIENT_VERSION_HEADER, PRODUCT_VERSION, TaskDeliverySchema, TaskSchema, type Task } from "@musubi/types";
import { db, user, account as authAccount, CALENDAR_SCOPE, TASK_SCOPE, calendars, calendarMembers, calendarTasks, tasks, externalCalendars, externalTasks, taskOutbox, saveCaldavAccount, createTask, updateTask, removeTask, replaceMemberToken, upsertExternalTask, discardRefusedTaskChange, TaskDiscardError, TaskSourceChangedError } from "@musubi/db";
import { config } from "@musubi/config";
import { issueMemberToken } from "../federation_tokens";
import { registerTaskRoutes } from "../task_routes";
import { requireAuth } from "../middleware/require_auth";
import { middlewareErrorHandler } from "../middleware/error_handler";
import { handlerStream } from "../handlers/stream";
import { caldavAdapter, icalToNormalizedTask, normalizedObjectChanges } from "./adapters/caldav";
import { toGoogleTask } from "./adapters/google";
import { toGraphTask, toNormalizedMicrosoftTask } from "./adapters/microsoft";
import { canonicalTaskProjection } from "./task_write";
import { discardTaskChangeFromCalendar, getAdapter, prepareTaskWrites } from "./engine";
import { deliverTaskOutbox } from "./task_delivery";
import { encryptSecret } from "./crypto";

// A CalDAV task edit through the production path (prepare, canonical commit,
// delivery) against an owned DAV server: a recurrence change no writer can
// express is refused before any PUT, an edit beside it still goes through,
// and a native EXRULE Musubi never imported survives every edit but clearing.
// The same server answers as Google Tasks for a Google home, and as Microsoft
// To Do for a To Do home.
async function main() {
  assert.equal(process.env.ENVIRONMENT, "test", "Use a disposable test database");
  assert.equal(config.api.syncOperationV1EncoderEnabled, true);
  const owner = `caldav-task-recurrence-${randomUUID()}`;
  const resources = new Map<string, { data: string; etag: string }>();
  const puts: string[] = [], putPaths: string[] = [];
  const xmlEscape = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const googleTasks = new Map<string, Record<string, unknown>>(), googlePatches: string[] = [];
  // To Do items by path. Completing an item that repeats in To Do completes
  // it and adds the next occurrence as a new item in the list: Graph names
  // the repetition (todoTask.recurrence, a patternedRecurrence) and returns
  // "the completed task in the series, and the next task in the series" when
  // a task of a recurring series is completed (outlookTask: complete).
  const todoItems = new Map<string, Record<string, unknown>>(), todoPatches: string[] = [];
  // Paths the DAV server answers with 503, as a calendar that is down.
  const down = new Set<string>();
  // Every request the calendars receive.
  let calendarRequests = 0;
  const server = createServer(async (req, res) => {
    calendarRequests++;
    try {
      const url = new URL(req.url!, "http://fixture.test"), method = req.method!;
      let body = ""; for await (const chunk of req) body += chunk;
      const google = /^\/tasks\/v1\/lists\/[^/]+\/tasks\/([^/]+)$/.exec(url.pathname);
      if (google) {
        const id = decodeURIComponent(google[1]!), remote = googleTasks.get(id)!;
        if (method === "PATCH") {
          assert.equal(req.headers["if-match"], remote.etag); googlePatches.push(id);
          Object.assign(remote, JSON.parse(body), { etag: `"g${googlePatches.length}"` });
        } else assert.equal(method, "GET");
        res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify(remote));
      }
      const todoList = /^\/graph\/me\/todo\/lists\/([^/]+)$/.exec(url.pathname);
      if (todoList) { assert.equal(method, "GET"); res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify({ id: decodeURIComponent(todoList[1]!), isOwner: true })); }
      if (url.pathname.startsWith("/graph/me/todo/lists/")) {
        const remote = todoItems.get(url.pathname)!;
        if (method === "PATCH") {
          assert.equal(req.headers["if-match"], remote["@odata.etag"]); todoPatches.push(url.pathname);
          const patch = JSON.parse(body), repeats = remote.recurrence && remote.status !== "completed" && patch.status === "completed";
          Object.assign(remote, patch, { "@odata.etag": `W/"t${todoPatches.length}"` });
          if (repeats) {
            const due = new Date(`${(remote.dueDateTime as { dateTime: string }).dateTime}Z`); due.setUTCDate(due.getUTCDate() + 1);
            const id = `next-${todoPatches.length}`;
            todoItems.set(url.pathname.replace(/[^/]+$/, id), { ...remote, id, status: "notStarted", "@odata.etag": `W/"n${todoPatches.length}"`,
              dueDateTime: { dateTime: due.toISOString().replace(/Z$/, ""), timeZone: "UTC" } });
          }
        } else assert.equal(method, "GET");
        res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify(remote));
      }
      const xml = (href: string, props: string) => { res.writeHead(207, { "content-type": "application/xml" }); res.end(`<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:response><d:href>${xmlEscape(href)}</d:href><d:propstat><d:prop>${props}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`); };
      if (method === "PROPFIND") return xml(url.pathname, body.includes("current-user-principal") ? "<d:current-user-principal><d:href>/dav/principal/</d:href></d:current-user-principal>"
        : body.includes("calendar-home-set") ? "<c:calendar-home-set><d:href>/dav/home/</d:href></c:calendar-home-set>"
        : body.includes("current-user-privilege-set") ? "<d:current-user-privilege-set><d:privilege><d:all/></d:privilege></d:current-user-privilege-set>"
        : "<d:resourcetype><d:collection/><c:calendar/></d:resourcetype>");
      if (method === "REPORT") {
        const href = new URL(/<(?:\w+:)?href[^>]*>([^<]+)<\/(?:\w+:)?href>/.exec(body)![1]!, "http://fixture.test").pathname, resource = resources.get(href)!;
        return xml(href, `<d:getetag>${xmlEscape(resource.etag)}</d:getetag><c:calendar-data>${xmlEscape(resource.data)}</c:calendar-data>`);
      }
      if (down.has(url.pathname)) { res.writeHead(503); return res.end(); }
      const resource = resources.get(url.pathname);
      if (method === "GET") {
        if (!resource) { res.writeHead(404); return res.end(); }
        res.writeHead(200, { "content-type": "text/calendar", etag: resource.etag }); return res.end(resource.data);
      }
      if (method === "DELETE") {
        if (!resource) { res.writeHead(404); return res.end(); }
        assert.equal(req.headers["if-match"], resource.etag); resources.delete(url.pathname); res.writeHead(204); return res.end();
      }
      assert.equal(method, "PUT"); assert.equal(req.headers["if-match"], resource?.etag);
      puts.push(body); putPaths.push(url.pathname); resources.set(url.pathname, { data: body, etag: `"w${puts.length}"` });
      res.writeHead(204, { etag: `"w${puts.length}"` }); return res.end();
    } catch (error) { res.writeHead(500); res.end(String(error)); }
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  // The API the apps call, with the delivery the handler starts after a commit.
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
  await db.insert(user).values({ id: owner, name: "CalDAV task recurrence", email: `${owner}@federated.invalid`, isExternal: true });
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
  const request = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(apiOrigin + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  try {
    const account = await saveCaldavAccount(owner, `${origin}/dav/`, "fixture", encryptSecret("fixture"));
    // One imported task per case, as a pull would leave it: canonical fields
    // and the projection baseline both read from the native resource.
    const seed = async (rule: string) => {
      const calendarID = randomUUID(), taskID = randomUUID(), uid = `native-${taskID}`, collection = `${origin}/dav/home/${calendarID}/`, href = `${collection}${uid}.ics`;
      const data = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Owned fixture//EN", "BEGIN:VTODO", `UID:${uid}`, "DTSTAMP:20260901T000000Z", "SUMMARY:Water", "DUE:20261019T160000Z", ...rule.split("\n").filter(Boolean), "X-PROVIDER-PRIVATE:keep", "END:VTODO", "END:VCALENDAR", ""].join("\r\n");
      resources.set(new URL(href).pathname, { data, etag: '"accepted"' });
      const parsed = icalToNormalizedTask({ url: href, etag: '"accepted"', data }); assert.ok(parsed);
      await db.insert(calendars).values({ id: calendarID, creatorID: owner, name: "Tasks", color: "#112233" });
      await db.insert(calendarMembers).values({ calendarID, userID: owner, role: "owner" });
      const [source] = await db.insert(externalCalendars).values({ calendarID, provider: "caldav", userID: owner, accountID: account.id, externalCalendarID: collection, supportsEvents: false, supportsTasks: true }).returning();
      const [stored] = await db.insert(tasks).values({ id: taskID, creatorID: owner, calendarID, originCalendarID: calendarID, revision: 1, title: parsed.title, status: parsed.status,
        due: parsed.due ?? null, isAllDay: parsed.isAllDay, sequence: parsed.sequence, recurrence: parsed.recurrence ?? null }).returning();
      await db.insert(calendarTasks).values({ taskID, calendarID });
      await db.insert(externalTasks).values({ taskID, calendarID, provider: "caldav", externalCalendarID: collection, externalTaskID: href, etag: '"accepted"', icalUid: uid,
        accountID: account.id, externalCalendarLinkID: source!.id, providerAccessRevision: source!.providerAccessRevision, projectionBaseline: canonicalTaskProjection(parsed), acceptedRevision: 1 });
      return { taskID, calendarID, href, stored: stored! };
    };
    // The task handler's order: prepare the destination, commit, deliver.
    const edit = async (seeded: Awaited<ReturnType<typeof seed>>, patch: Partial<Task>) => {
      const current = TaskSchema.parse({ ...seeded.stored, calendarIDs: [seeded.calendarID] });
      const next = TaskSchema.parse({ ...current, ...patch, revision: current.revision! + 1 });
      const preparedDestinations = await prepareTaskWrites(next, [{ calendarID: seeded.calendarID, action: "update" }]);
      assert.ok(await updateTask(seeded.taskID, patch, { actorID: owner, mutationID: randomUUID(), expectedRevision: current.revision!, expectedProviderReadRetiredGeneration: 0, preparedDestinations }));
      const [row] = await db.select().from(taskOutbox).where(eq(taskOutbox.taskID, seeded.taskID)).orderBy(desc(taskOutbox.createdAt)).limit(1);
      const before = puts.length;
      const result = await deliverTaskOutbox(row!.id, () => caldavAdapter);
      return { status: result?.status, code: result?.errorCode ?? null, writes: puts.length - before, data: resources.get(new URL(seeded.href).pathname)!.data };
    };
    const daily = "RRULE:FREQ=DAILY;COUNT=3", refused = { status: "blocked", code: "task-recurrence-projection-unsupported", writes: 0 };
    const outcome = ({ status, code, writes }: { status?: string; code: string | null; writes: number }) => ({ status, code, writes });

    // A recurrence change no writer can express: refused, nothing written.
    for (const [rule, recurrence] of [
      [daily, `${daily}\nRDATE;VALUE=PERIOD:20261025T090000Z/PT1H`],
      [daily, `${daily}\nEXDATE;TZID=W. Europe Standard Time:20261020T180000`],
      ["", "INTERVAL=2"],
      [daily, `${daily}\nEXRULE:FREQ=DAILY;INTERVAL=2;COUNT=1`],
    ] as const) {
      const seeded = await seed(rule), result = await edit(seeded, { recurrence });
      assert.deepEqual(outcome(result), refused, recurrence);
      assert.equal(result.data, resources.get(new URL(seeded.href).pathname)!.data);
      assert.ok(rule === "" ? !/RRULE/.test(result.data) : result.data.includes(rule), recurrence);
    }
    // A malformed rule inside the pinned v1 profile is refused at the commit
    // itself (docs/protocol/sync-operation-v1.md): the user gets the error.
    const malformed = await seed(daily);
    await assert.rejects(() => edit(malformed, { recurrence: "RRULE:FREQ=FOO" }), (error: unknown) => (error as { capability?: string }).capability === "recurrence");
    assert.equal((await db.select().from(tasks).where(eq(tasks.id, malformed.taskID)))[0]!.recurrence, daily);
    assert.equal((await db.select().from(taskOutbox).where(eq(taskOutbox.taskID, malformed.taskID))).length, 0);
    // A writable change and a title edit are written; the native line stays.
    const exdate = await seed(daily), excluded = await edit(exdate, { recurrence: `${daily}\nEXDATE:20261020T160000Z` });
    assert.deepEqual(outcome(excluded), { status: "completed", code: null, writes: 1 });
    assert.match(excluded.data, /EXDATE:20261020T160000Z/); assert.match(excluded.data, /X-PROVIDER-PRIVATE:keep/);
    const odd = await seed("RRULE;X-P=1:FREQ=DAILY;COUNT=3\nEXDATE;TZID=Europe/Prague:20261020T180000"), renamed = await edit(odd, { title: "Renamed" });
    assert.deepEqual(outcome(renamed), { status: "completed", code: null, writes: 1 });
    assert.ok(renamed.data.includes("SUMMARY:Renamed") && renamed.data.includes("RRULE;X-P=1:FREQ=DAILY;COUNT=3") && renamed.data.includes("EXDATE;TZID=Europe/Prague:20261020T180000"), renamed.data);

    // A native EXRULE Musubi never imported: kept by a rule edit and a title
    // edit, removed with a cleared repetition, refused for an all-day switch.
    const exrule = "EXRULE:FREQ=DAILY;INTERVAL=3;COUNT=3", series = `RRULE:FREQ=DAILY;COUNT=9\n${exrule}`;
    const kept = await seed(series);
    assert.equal(kept.stored.recurrence, "RRULE:FREQ=DAILY;COUNT=9", "EXRULE is not imported");
    const withExdate = await edit(kept, { recurrence: "RRULE:FREQ=DAILY;COUNT=9\nEXDATE:20261020T160000Z" });
    assert.deepEqual(outcome(withExdate), { status: "completed", code: null, writes: 1 });
    assert.ok(withExdate.data.includes(exrule) && withExdate.data.includes("EXDATE:20261020T160000Z"), withExdate.data);
    const titled = await edit(await seed(series), { title: "Renamed" });
    assert.deepEqual(outcome(titled), { status: "completed", code: null, writes: 1 }); assert.ok(titled.data.includes(exrule));
    // Clearing the repetition removes the EXRULE with the rule. A frozen v1
    // plan cannot name the EXRULE, so this change is admitted to the legacy
    // writer, with the v1 encoder on and off.
    for (const encoder of [true, false]) {
      config.api.syncOperationV1EncoderEnabled = encoder;
      try {
        const seeded = await seed(series), cleared = await edit(seeded, { recurrence: null });
        assert.deepEqual(outcome(cleared), { status: "completed", code: null, writes: 1 }, `encoder ${encoder}`); assert.doesNotMatch(cleared.data, /RRULE|EXRULE/);
        const [row] = await db.select().from(taskOutbox).where(eq(taskOutbox.taskID, seeded.taskID));
        assert.equal(Object.prototype.hasOwnProperty.call(row!.payload, "operationEnvelope"), false);
      } finally { config.api.syncOperationV1EncoderEnabled = true; }
    }
    // All-day on or off: a COUNT EXRULE keeps its meaning and stays; one whose
    // UNTIL would no longer match DUE's value type is refused.
    const counted = await edit(await seed(series), { isAllDay: true });
    assert.deepEqual(outcome(counted), { status: "completed", code: null, writes: 1 }); assert.ok(counted.data.includes(exrule) && counted.data.includes("DUE;VALUE=DATE:20261019"), counted.data);
    const untilRule = "EXRULE:FREQ=DAILY;INTERVAL=3;UNTIL=20261025T160000Z";
    const switched = await edit(await seed(`RRULE:FREQ=DAILY;COUNT=9\n${untilRule}`), { isAllDay: true });
    assert.deepEqual(outcome(switched), refused); assert.ok(switched.data.includes(untilRule) && switched.data.includes("DUE:20261019T160000Z"));

    // From the edit in the app to the provider, through the API.
    const revision = async (taskID: string) => (await db.select({ revision: tasks.revision }).from(tasks).where(eq(tasks.id, taskID)))[0]!.revision;
    const rows = (taskID: string) => db.select().from(taskOutbox).where(eq(taskOutbox.taskID, taskID)).orderBy(asc(taskOutbox.createdAt), asc(taskOutbox.position));
    const at = async (taskID: string, calendarID: string) => (await rows(taskID)).filter(row => row.calendarID === calendarID).pop()!;
    const state = async (taskID: string, calendarID: string) => { const row = await at(taskID, calendarID); return [row.status, row.errorCode]; };
    // The home calendar's baseline: the task's origin.
    const baselineOf = async (taskID: string) => (await db.select({ baseline: externalTasks.projectionBaseline }).from(externalTasks).innerJoin(tasks, eq(tasks.id, externalTasks.taskID))
      .where(and(eq(externalTasks.taskID, taskID), eq(externalTasks.calendarID, tasks.originCalendarID))))[0]!.baseline as Record<string, unknown>;
    const stored = async (taskID: string) => (await db.select().from(tasks).where(eq(tasks.id, taskID)))[0]!;
    const shown = async (taskID: string, calendarID: string) => TaskDeliverySchema.parse((await request("GET", `/api/v1/tasks/${taskID}/delivery`)).body).targets.find(target => target.calendarId === calendarID)!;
    const data = (href: string) => resources.get(new URL(href).pathname)!.data;
    // A pull of one native task, as the sync engine applies it.
    const pull = async (seeded: { calendarID: string; href: string }, ics: string, etag: string) => {
      const [source] = await db.select().from(externalCalendars).where(eq(externalCalendars.calendarID, seeded.calendarID));
      const task = icalToNormalizedTask({ url: seeded.href, etag, data: ics })!;
      const values = { title: task.title, description: task.description, status: task.status, start: task.start, due: task.due, isAllDay: task.isAllDay, completedAt: task.completedAt,
        percentComplete: task.percentComplete, priority: task.priority, recurrence: task.recurrence, relatedTo: task.relatedTo, sequence: task.sequence, url: task.url };
      return upsertExternalTask("caldav", owner, seeded.calendarID, source!.externalCalendarID, seeded.href, values, etag, task.icalUid ?? null, undefined,
        { sourceID: source!.id, accountID: source!.accountID, providerAccessRevision: source!.providerAccessRevision }, canonicalTaskProjection(task));
    };
    const writesTo = (calendarID: string) => putPaths.filter(path => path.startsWith(`/dav/home/${calendarID}/`)).length;
    // A call through the API, then every delivery it started. An edit
    // waiting behind a refused change starts none.
    const viaApp = async (taskID: string, method: string, path: string, body: unknown, waiting = false) => {
      const before = (await rows(taskID)).length, response = await request(method, path, body);
      if (response.status < 300 && !waiting) for (let n = (await rows(taskID)).length - before; n > 0; n--) await delivered();
      return response;
    };
    const patchApp = async (taskID: string, patch: Partial<Task>) => viaApp(taskID, "PATCH", `/api/v1/task-mutations/${taskID}`, { patch, expectedRevision: await revision(taskID) });
    const patchWaiting = async (taskID: string, patch: Partial<Task>) => viaApp(taskID, "PATCH", `/api/v1/task-mutations/${taskID}`, { patch, expectedRevision: await revision(taskID) }, true);
    const discard = async (taskID: string, operationID: string) => viaApp(taskID, "POST", `/api/v1/task-mutations/${taskID}/delivery/${operationID}/discard-recurrence`, { expectedRevision: await revision(taskID) });
    // A commit as an older server accepted it: every destination prepared,
    // none refusing; `accept` also delivers it.
    const commit = async (taskID: string, patch: Partial<Task>) => {
      const calendarIDs = (await db.select({ calendarID: calendarTasks.calendarID }).from(calendarTasks).where(eq(calendarTasks.taskID, taskID))).map(row => row.calendarID);
      const current = TaskSchema.parse({ ...await stored(taskID), calendarIDs }), next = TaskSchema.parse({ ...current, ...patch, revision: current.revision! + 1 });
      const before = (await rows(taskID)).length;
      const preparedDestinations = await prepareTaskWrites(next, calendarIDs.map(calendarID => ({ calendarID, action: "update" as const })), { from: current });
      assert.ok(await updateTask(taskID, patch, { actorID: owner, mutationID: randomUUID(), expectedRevision: current.revision!, expectedProviderReadRetiredGeneration: 0, preparedDestinations }));
      return (await rows(taskID)).slice(before);
    };
    const accept = async (taskID: string, patch: Partial<Task>) => { for (const row of await commit(taskID, patch)) await deliverTaskOutbox(row.id, getAdapter); };
    // A second CalDAV calendar the task is linked to through the API.
    const mirror = async (seeded: Awaited<ReturnType<typeof seed>>) => {
      const calendarID = randomUUID(), collection = `${origin}/dav/home/${calendarID}/`;
      await db.insert(calendars).values({ id: calendarID, creatorID: owner, name: "Mirror", color: "#445566" });
      await db.insert(calendarMembers).values({ calendarID, userID: owner, role: "owner" });
      await db.insert(externalCalendars).values({ calendarID, provider: "caldav", userID: owner, accountID: account.id, externalCalendarID: collection, supportsEvents: false, supportsTasks: true });
      const linked = await viaApp(seeded.taskID, "POST", `/api/v1/task-mutations/${seeded.taskID}/link`, { calendarID, expectedRevision: await revision(seeded.taskID) });
      assert.equal(linked.status, 200, JSON.stringify(linked.body));
      return calendarID;
    };
    const mirrorData = async (taskID: string, calendarID: string) => {
      const [mapping] = await db.select().from(externalTasks).where(and(eq(externalTasks.taskID, taskID), eq(externalTasks.calendarID, calendarID)));
      return mapping ? data(mapping.externalTaskID) : null;
    };
    // A task whose home is a Google task list, as a pull would leave it.
    const googleAccount = randomUUID();
    await db.insert(authAccount).values({ id: randomUUID(), userId: owner, providerId: "google", accountId: googleAccount, scope: "https://www.googleapis.com/auth/tasks",
      accessToken: "fixture.access", refreshToken: "fixture.refresh", accessTokenExpiresAt: new Date(Date.now() + 3_600_000) });
    const seedGoogle = async () => {
      const calendarID = randomUUID(), taskID = randomUUID(), nativeID = `native-${taskID}`, list = `list-${calendarID}`;
      await db.insert(calendars).values({ id: calendarID, creatorID: owner, name: "Google tasks", color: "#112233" });
      await db.insert(calendarMembers).values({ calendarID, userID: owner, role: "owner" });
      const [source] = await db.insert(externalCalendars).values({ calendarID, provider: "google", userID: owner, accountID: googleAccount, externalCalendarID: `musubi-google-task-list:${list}`, supportsEvents: false, supportsTasks: true }).returning();
      const [row] = await db.insert(tasks).values({ id: taskID, creatorID: owner, calendarID, originCalendarID: calendarID, revision: 1, title: "Water", status: "needs-action", due: new Date("2026-10-19T16:00:00Z"), isAllDay: false }).returning();
      await db.insert(calendarTasks).values({ taskID, calendarID });
      const projection = toGoogleTask(TaskSchema.parse({ ...row, calendarIDs: [calendarID] }));
      googleTasks.set(nativeID, { kind: "tasks#task", id: nativeID, etag: '"g0"', ...projection });
      await db.insert(externalTasks).values({ taskID, calendarID, provider: "google", externalCalendarID: source!.externalCalendarID, externalTaskID: nativeID, etag: '"g0"',
        accountID: googleAccount, externalCalendarLinkID: source!.id, providerAccessRevision: source!.providerAccessRevision, projectionBaseline: projection, acceptedRevision: 1 });
      return { taskID, calendarID, remote: () => googleTasks.get(nativeID)!, patches: () => googlePatches.filter(id => id === nativeID).length };
    };
    // A task whose home is a To Do list and that repeats there; Musubi reads
    // and writes no To Do repetition, so it shows none.
    const todoAccount = randomUUID();
    await db.insert(authAccount).values({ id: randomUUID(), userId: owner, providerId: "microsoft", accountId: todoAccount, scope: `${CALENDAR_SCOPE.microsoft},${TASK_SCOPE.microsoft}`,
      accessToken: "fixture.access", refreshToken: "fixture.refresh", accessTokenExpiresAt: new Date(Date.now() + 3_600_000) });
    const seedTodo = async () => {
      const calendarID = randomUUID(), taskID = randomUUID(), nativeID = `native-${taskID}`, list = `list-${calendarID}`, path = `/graph/me/todo/lists/${list}/tasks/${nativeID}`;
      await db.insert(calendars).values({ id: calendarID, creatorID: owner, name: "To Do", color: "#112233" });
      await db.insert(calendarMembers).values({ calendarID, userID: owner, role: "owner" });
      const [source] = await db.insert(externalCalendars).values({ calendarID, provider: "microsoft", userID: owner, accountID: todoAccount, externalCalendarID: `musubi-microsoft-task-list:${list}`, supportsEvents: false, supportsTasks: true }).returning();
      const native = { id: nativeID, "@odata.etag": 'W/"t0"', title: "Water", body: { content: "", contentType: "text" }, importance: "normal", status: "notStarted",
        dueDateTime: { dateTime: "2026-10-19T16:00:00.0000000", timeZone: "UTC" }, startDateTime: null,
        recurrence: { pattern: { type: "daily", interval: 1 }, range: { type: "noEnd", startDate: "2026-10-19" } } };
      todoItems.set(path, native);
      const read = toNormalizedMicrosoftTask(native); assert.equal(read.recurrence, null);
      const [row] = await db.insert(tasks).values({ id: taskID, creatorID: owner, calendarID, originCalendarID: calendarID, revision: 1, title: read.title, status: read.status, due: read.due ?? null, isAllDay: read.isAllDay }).returning();
      await db.insert(calendarTasks).values({ taskID, calendarID });
      const projection = toGraphTask(TaskSchema.parse({ ...row, calendarIDs: [calendarID] }));
      await db.insert(externalTasks).values({ taskID, calendarID, provider: "microsoft", externalCalendarID: source!.externalCalendarID, externalTaskID: nativeID, etag: 'W/"t0"',
        accountID: todoAccount, externalCalendarLinkID: source!.id, providerAccessRevision: source!.providerAccessRevision, projectionBaseline: projection, acceptedRevision: 1 });
      // A pull of every item in the list, as the sync engine applies it.
      const pullList = async () => {
        for (const [itemPath, item] of todoItems) if (itemPath.startsWith(path.replace(/[^/]+$/, ""))) {
          const task = toNormalizedMicrosoftTask(item);
          await upsertExternalTask("microsoft", owner, calendarID, source!.externalCalendarID, String(item.id), { title: task.title, description: task.description, status: task.status,
            start: task.start, due: task.due, isAllDay: task.isAllDay, completedAt: task.completedAt, percentComplete: task.percentComplete, priority: task.priority, recurrence: task.recurrence,
            relatedTo: task.relatedTo, sequence: task.sequence, url: task.url }, String(item["@odata.etag"]), null, undefined,
          { sourceID: source!.id, accountID: source!.accountID, providerAccessRevision: source!.providerAccessRevision }, toGraphTask(TaskSchema.parse({ ...task, id: randomUUID(), creatorID: owner, calendarID })));
        }
      };
      return { taskID, calendarID, remote: () => todoItems.get(path)!, patches: () => todoPatches.filter(patched => patched === path).length, pullList,
        listed: async () => db.select({ title: tasks.title, status: tasks.status, due: tasks.due }).from(tasks).where(eq(tasks.calendarID, calendarID)).orderBy(asc(tasks.due)) };
    };
    const unwritable = `${daily}\nRDATE;VALUE=PERIOD:20261025T090000Z/PT1H`, untilSeries = `RRULE:FREQ=DAILY;COUNT=9\n${untilRule}`;
    const blocked = ["blocked", "task-recurrence-projection-unsupported"], completed = ["completed", null];
    // An all-day switch as the web and mobile apps send it: due moved to midnight.
    const allDay = { isAllDay: true, due: new Date("2026-10-19T00:00:00.000Z") };
    const refusedInApi = async (seeded: Awaited<ReturnType<typeof seed>>, patch: Partial<Task>) => {
      const writesBefore = puts.length, refusal = await patchApp(seeded.taskID, patch);
      assert.equal(refusal.status, 403); assert.equal(refusal.body.capability, "recurrence"); assert.match(refusal.body.error, /No changes were saved\.$/);
      assert.equal(await revision(seeded.taskID), 1); assert.equal((await rows(seeded.taskID)).length, 0); assert.equal(puts.length, writesBefore);
    };

    // The cases in the PR text: the calendar (the task's home, or a second
    // calendar it is linked to), whether that calendar can store the change,
    // and the change. The home calendar alone decides whether an edit is
    // allowed; a linked calendar that cannot store it shows its own blocked
    // state and is never written half. Discarding a home refusal always works.
    const cases: Record<string, () => Promise<void>> = {
      "CalDAV home | yes | rule": async () => {
        const s = await seed(daily);
        assert.equal((await patchApp(s.taskID, { recurrence: "RRULE:FREQ=DAILY;COUNT=5" })).status, 200);
        assert.deepEqual(await state(s.taskID, s.calendarID), completed); assert.match(data(s.href), /RRULE:FREQ=DAILY;COUNT=5/);
      },
      "CalDAV home | yes | all-day": async () => {
        const s = await seed(daily);
        assert.equal((await patchApp(s.taskID, allDay)).status, 200);
        assert.deepEqual(await state(s.taskID, s.calendarID), completed); assert.match(data(s.href), /DUE;VALUE=DATE:20261019/);
      },
      "CalDAV home | yes | plain": async () => {
        const s = await seed(daily);
        assert.equal((await patchApp(s.taskID, { title: "Plain" })).status, 200);
        assert.deepEqual(await state(s.taskID, s.calendarID), completed); assert.match(data(s.href), /SUMMARY:Plain/);
      },
      "CalDAV home | yes | discard": async () => {
        const s = await seed(daily);
        assert.equal((await patchApp(s.taskID, { title: "Plain" })).status, 200);
        assert.equal((await discard(s.taskID, (await at(s.taskID, s.calendarID)).id)).status, 409);
        assert.equal(await revision(s.taskID), 2);
      },
      "CalDAV home | no | rule": async () => {
        await refusedInApi(await seed(daily), { recurrence: unwritable, title: "Not saved" });
        // A new task is refused the same way, before it exists.
        const id = randomUUID(), { calendarID } = await seed(daily);
        const created = await request("POST", "/api/v1/task-mutations", { id, calendarID, title: "New", status: "needs-action", due: "2026-10-19T16:00:00.000Z", isAllDay: false, recurrence: unwritable });
        assert.equal(created.status, 403, JSON.stringify(created.body)); assert.equal(created.body.capability, "recurrence");
        assert.equal((await db.select().from(tasks).where(eq(tasks.id, id))).length, 0); assert.equal((await rows(id)).length, 0);
      },
      "CalDAV home | no | all-day": async () => { await refusedInApi(await seed(untilSeries), allDay); },
      "CalDAV home | no | plain": async () => {
        // A refused change waits, and so does every edit after it: the
        // calendar may have changed meanwhile, so only a discard, which reads
        // it, ends the wait. The dialog names what a discard drops.
        const s = await seed(daily);
        await accept(s.taskID, { recurrence: unwritable });
        const [refused] = await rows(s.taskID);
        assert.equal((await patchWaiting(s.taskID, { title: "After" })).status, 200);
        assert.deepEqual((await rows(s.taskID)).map(row => [row.status, row.errorCode]), [blocked, ["pending", null]]);
        assert.deepEqual([(await shown(s.taskID, s.calendarID)).operationId, (await shown(s.taskID, s.calendarID)).reason, (await shown(s.taskID, s.calendarID)).discardDrops], [refused!.id, "recurrence-unsupported", ["repetition", "title"]]);
        assert.doesNotMatch(data(s.href), /After|PERIOD/);
        // Putting the original rule back still waits, and the dialog then
        // names only the title.
        assert.equal((await patchWaiting(s.taskID, { recurrence: daily })).status, 200);
        assert.deepEqual((await shown(s.taskID, s.calendarID)).discardDrops, ["title"]); assert.doesNotMatch(data(s.href), /After/);
        // A title a pull brought in after the refusal is not the person's,
        // although the next edit's patch against the calendar names it: the
        // dialog names only what the waiting changes edited (review of
        // 8f1cb00, #4).
        const p = await seed(daily);
        await accept(p.taskID, { recurrence: unwritable });
        const remote = data(p.href).replace("SUMMARY:Water", "SUMMARY:Remote");
        resources.set(new URL(p.href).pathname, { data: remote, etag: '"remote"' });
        assert.equal(await pull(p, remote, '"remote"'), true); assert.equal((await stored(p.taskID)).title, "Water");
        assert.equal((await patchWaiting(p.taskID, { priority: 1 })).status, 200);
        assert.deepEqual((await shown(p.taskID, p.calendarID)).discardDrops, ["priority", "repetition"]);
        // A change queued before the record: the whole difference, as before.
        await db.update(taskOutbox).set({ payload: sql`${taskOutbox.payload} #- '{providerProjection,edited}'` }).where(and(eq(taskOutbox.taskID, p.taskID), eq(taskOutbox.status, "pending")));
        assert.deepEqual((await shown(p.taskID, p.calendarID)).discardDrops, ["priority", "repetition", "title"]);
      },
      "CalDAV home | no | discard": async () => {
        // A rule change: the calendar's version comes back, with a title the
        // calendar changed after the refusal (review of b1a4428, #1). The
        // waiting edits are dropped; nothing is written.
        const s = await seed(series);
        await accept(s.taskID, { recurrence: unwritable });
        assert.equal((await patchWaiting(s.taskID, { title: "After" })).status, 200);
        const [refused] = await rows(s.taskID) as [Awaited<ReturnType<typeof rows>>[number]];
        const remote = data(s.href).replace("SUMMARY:Water", "SUMMARY:Remote");
        resources.set(new URL(s.href).pathname, { data: remote, etag: '"remote"' });
        await pull(s, remote, '"remote"');
        assert.equal((await stored(s.taskID)).title, "After", "a pull leaves a task with a waiting change alone");
        const writes = puts.length;
        assert.equal((await discard(s.taskID, refused.id)).status, 200);
        assert.deepEqual([(await stored(s.taskID)).title, (await stored(s.taskID)).recurrence], ["Remote", "RRULE:FREQ=DAILY;COUNT=9"]);
        assert.deepEqual((await rows(s.taskID)).map(row => [row.status, row.errorCode]), Array(2).fill(["not-needed", "recurrence-discarded"]));
        assert.equal(puts.length, writes); assert.ok(data(s.href).includes(exrule));
        assert.equal((await discard(s.taskID, refused.id)).status, 409);
        // The next edit starts from the calendar's version.
        assert.equal((await patchApp(s.taskID, { title: "Next" })).status, 200);
        assert.deepEqual(await state(s.taskID, s.calendarID), completed); assert.ok(data(s.href).includes("SUMMARY:Next") && data(s.href).includes(exrule), data(s.href));
        // An all-day change: the flag comes back with the due the calendar
        // holds, so the task is due at 16:00 again (review of 76076f4).
        const d = await seed(untilSeries);
        await accept(d.taskID, { ...allDay, title: "Day" });
        assert.deepEqual(await state(d.taskID, d.calendarID), blocked);
        assert.equal((await discard(d.taskID, (await at(d.taskID, d.calendarID)).id)).status, 200);
        assert.deepEqual([(await stored(d.taskID)).isAllDay, (await stored(d.taskID)).due?.toISOString(), (await stored(d.taskID)).title], [false, "2026-10-19T16:00:00.000Z", "Water"]);
        // Gone from the calendar: the discard takes that version, as a pull
        // that finds the task gone does, and writes nothing.
        const g = await seed(daily);
        await accept(g.taskID, { recurrence: unwritable });
        resources.delete(new URL(g.href).pathname);
        const gonePuts = puts.length;
        assert.equal((await discard(g.taskID, (await at(g.taskID, g.calendarID)).id)).status, 200);
        assert.ok((await stored(g.taskID)).deletedAt); assert.equal(puts.length, gonePuts);
        assert.deepEqual((await rows(g.taskID)).map(row => [row.status, row.errorCode]), [["not-needed", "recurrence-discarded"]]);
        // The calendar down during a discard: 503, nothing changed, and a
        // later discard works.
        const u = await seed(daily);
        await accept(u.taskID, { recurrence: unwritable });
        down.add(new URL(u.href).pathname);
        const unreachable = await discard(u.taskID, (await at(u.taskID, u.calendarID)).id);
        assert.deepEqual([unreachable.status, unreachable.body.code], [503, "task-calendar-unavailable"]);
        assert.deepEqual([(await stored(u.taskID)).recurrence, await state(u.taskID, u.calendarID)], [unwritable, blocked]);
        down.delete(new URL(u.href).pathname);
        assert.equal((await discard(u.taskID, (await at(u.taskID, u.calendarID)).id)).status, 200);
      },
      "CalDAV mirror | yes | rule": async () => {
        // Clearing the repetition: the linked calendar now gets the task.
        const s = await seed(daily), m = await mirror(s);
        assert.deepEqual(await state(s.taskID, m), blocked);
        assert.equal((await patchApp(s.taskID, { recurrence: null })).status, 200);
        assert.deepEqual([await state(s.taskID, s.calendarID), await state(s.taskID, m)], [completed, completed]);
        assert.doesNotMatch(data(s.href), /RRULE/); assert.match((await mirrorData(s.taskID, m))!, /SUMMARY:Water/); assert.doesNotMatch((await mirrorData(s.taskID, m))!, /RRULE/);
      },
      "CalDAV mirror | yes | all-day": async () => {
        const s = await seed(""), m = await mirror(s);
        assert.deepEqual(await state(s.taskID, m), completed);
        assert.equal((await patchApp(s.taskID, allDay)).status, 200);
        assert.deepEqual([await state(s.taskID, s.calendarID), await state(s.taskID, m)], [completed, completed]);
        assert.match(data(s.href), /DUE;VALUE=DATE:20261019/); assert.match((await mirrorData(s.taskID, m))!, /DUE;VALUE=DATE:20261019/);
      },
      "CalDAV mirror | yes | plain": async () => {
        const s = await seed(""), m = await mirror(s);
        assert.equal((await patchApp(s.taskID, { title: "Plain" })).status, 200);
        assert.deepEqual([await state(s.taskID, s.calendarID), await state(s.taskID, m)], [completed, completed]);
        assert.match(data(s.href), /SUMMARY:Plain/); assert.match((await mirrorData(s.taskID, m))!, /SUMMARY:Plain/);
      },
      "CalDAV mirror | yes | discard": async () => {
        const s = await seed(""), m = await mirror(s);
        assert.equal((await discard(s.taskID, (await at(s.taskID, m)).id)).status, 409);
      },
      "CalDAV mirror | no | rule": async () => {
        // A changed rule of a repeating task: the home writes it, the linked
        // calendar is blocked with its own reason and never written.
        const s = await seed(daily), m = await mirror(s);
        assert.equal((await patchApp(s.taskID, { recurrence: "RRULE:FREQ=DAILY;COUNT=5" })).status, 200);
        assert.deepEqual([await state(s.taskID, s.calendarID), await state(s.taskID, m)], [completed, blocked]);
        assert.match(data(s.href), /COUNT=5/); assert.equal(writesTo(m), 0); assert.equal((await shown(s.taskID, m)).reason, "linked-recurrence-unsupported");
        // A repetition added to a task the linked calendar holds: that copy
        // stays as it was.
        const t = await seed(""), n = await mirror(t), before = await mirrorData(t.taskID, n);
        assert.equal((await patchApp(t.taskID, { recurrence: daily, title: "Repeats" })).status, 200);
        assert.deepEqual([await state(t.taskID, t.calendarID), await state(t.taskID, n)], [completed, blocked]);
        assert.match(data(t.href), /RRULE:FREQ=DAILY;COUNT=3/); assert.equal(await mirrorData(t.taskID, n), before); assert.equal(writesTo(n), 1);
      },
      "CalDAV mirror | no | all-day": async () => {
        const s = await seed(daily), m = await mirror(s);
        assert.equal((await patchApp(s.taskID, allDay)).status, 200);
        assert.deepEqual([await state(s.taskID, s.calendarID), await state(s.taskID, m)], [completed, blocked]);
        assert.match(data(s.href), /DUE;VALUE=DATE:20261019/); assert.equal(writesTo(m), 0);
      },
      "CalDAV mirror | no | plain": async () => {
        const s = await seed(daily), m = await mirror(s);
        assert.equal((await patchApp(s.taskID, { title: "Plain" })).status, 200);
        assert.deepEqual([await state(s.taskID, s.calendarID), await state(s.taskID, m)], [completed, blocked]);
        assert.match(data(s.href), /SUMMARY:Plain/); assert.equal(writesTo(m), 0);
      },
      "CalDAV mirror | no | discard": async () => {
        // The home's refusal takes back the home's version; the linked
        // calendar's refusal is dropped without a request, its copy unchanged.
        const s = await seed(daily), m = await mirror(s);
        await accept(s.taskID, { recurrence: unwritable });
        assert.deepEqual([await state(s.taskID, s.calendarID), await state(s.taskID, m)], [blocked, blocked]);
        assert.deepEqual([(await shown(s.taskID, s.calendarID)).reason, (await shown(s.taskID, m)).reason], ["recurrence-unsupported", "linked-recurrence-unsupported"]);
        assert.deepEqual([(await shown(s.taskID, s.calendarID)).actions, (await shown(s.taskID, m)).actions], [["discard"], ["drop"]]);
        const linked = (await at(s.taskID, m)).id;
        assert.equal((await discard(s.taskID, linked)).status, 200);
        assert.equal((await discard(s.taskID, (await at(s.taskID, s.calendarID)).id)).status, 200);
        assert.equal((await stored(s.taskID)).recurrence, daily);
        // The home's version, repeating again, goes on to the linked calendar, which refuses it.
        const dropped = (await db.select().from(taskOutbox).where(eq(taskOutbox.id, linked)))[0]!;
        assert.deepEqual([await state(s.taskID, s.calendarID), [dropped.status, dropped.errorCode], await state(s.taskID, m)],
          [["not-needed", "recurrence-discarded"], ["not-needed", "unconfirmed-discarded"], blocked]); assert.equal(writesTo(m), 0);
      },
      "Google home | no repetition | rule": async () => {
        // Google keeps the task without its repetition: nothing to send.
        const g = await seedGoogle();
        assert.equal((await patchApp(g.taskID, { recurrence: daily })).status, 200);
        assert.deepEqual(await state(g.taskID, g.calendarID), completed); assert.equal(g.patches(), 0);
      },
      "Google home | no repetition | all-day": async () => {
        const g = await seedGoogle();
        assert.equal((await patchApp(g.taskID, allDay)).status, 200);
        assert.deepEqual(await state(g.taskID, g.calendarID), completed); assert.equal(g.patches(), 0);
      },
      "Google home | no repetition | plain": async () => {
        const g = await seedGoogle();
        assert.equal((await patchApp(g.taskID, { title: "Plain" })).status, 200);
        assert.deepEqual(await state(g.taskID, g.calendarID), completed); assert.equal(g.remote().title, "Plain");
      },
      "Google home | no repetition | discard": async () => {
        const g = await seedGoogle();
        assert.equal((await patchApp(g.taskID, { title: "Plain" })).status, 200);
        assert.equal((await discard(g.taskID, (await at(g.taskID, g.calendarID)).id)).status, 409);
        // A refused row by hand (Google's writer never refuses): the fields
        // Google stores come back from it, the ones it does not stay.
        const [row] = await commit(g.taskID, { recurrence: daily, title: "Kept" });
        await db.update(taskOutbox).set({ status: "blocked", errorCode: "task-recurrence-projection-unsupported" }).where(eq(taskOutbox.id, row!.id));
        assert.deepEqual([(await shown(g.taskID, g.calendarID)).reason, (await shown(g.taskID, g.calendarID)).discardDrops], ["recurrence-unsupported", ["title"]]);
        g.remote().title = "Remote"; g.remote().etag = '"g-remote"';
        assert.equal((await discard(g.taskID, row!.id)).status, 200);
        const task = await stored(g.taskID);
        assert.deepEqual([task.title, task.recurrence, task.isAllDay, task.due?.toISOString()], ["Remote", daily, false, "2026-10-19T16:00:00.000Z"]);
        assert.deepEqual(await state(g.taskID, g.calendarID), ["not-needed", "recurrence-discarded"]); assert.equal(g.patches(), 1);
      },
      "To Do home | no repetition | rule": async () => {
        const t = await seedTodo();
        assert.equal((await patchApp(t.taskID, { recurrence: daily })).status, 200);
        assert.deepEqual(await state(t.taskID, t.calendarID), completed); assert.equal(t.patches(), 0);
        assert.deepEqual(t.remote().recurrence, { pattern: { type: "daily", interval: 1 }, range: { type: "noEnd", startDate: "2026-10-19" } }, "To Do keeps its own repetition");
      },
      "To Do home | no repetition | all-day": async () => {
        const t = await seedTodo();
        assert.equal((await patchApp(t.taskID, allDay)).status, 200);
        assert.deepEqual(await state(t.taskID, t.calendarID), completed); assert.equal(t.patches(), 1);
        assert.deepEqual(t.remote().dueDateTime, { dateTime: "2026-10-19T00:00:00.000", timeZone: "UTC" }); assert.ok(t.remote().recurrence);
      },
      "To Do home | no repetition | plain": async () => {
        // Completing the task writes its status alone. To Do completes that
        // item and adds the next occurrence as a new one, which the next
        // pull imports once as a task of its own.
        const t = await seedTodo();
        assert.equal((await patchApp(t.taskID, { status: "completed" })).status, 200);
        assert.deepEqual(await state(t.taskID, t.calendarID), completed); assert.equal(t.patches(), 1);
        assert.equal(t.remote().status, "completed"); assert.ok(t.remote().recurrence, "the repetition stays To Do's");
        await t.pullList(); await t.pullList();
        assert.deepEqual((await t.listed()).map(task => [task.title, task.status, task.due?.toISOString()]),
          [["Water", "completed", "2026-10-19T16:00:00.000Z"], ["Water", "needs-action", "2026-10-20T16:00:00.000Z"]]);
        assert.deepEqual(await state(t.taskID, t.calendarID), completed);
      },
      "To Do home | no repetition | discard": async () => {
        const t = await seedTodo();
        assert.equal((await patchApp(t.taskID, { title: "Plain" })).status, 200);
        assert.equal((await discard(t.taskID, (await at(t.taskID, t.calendarID)).id)).status, 409);
        assert.equal(t.remote().title, "Plain");
      },
    };
    // The cells of docs/testing/task-repetition-cases.md, one case each.
    const changes = ["rule", "all-day", "plain", "discard"];
    const table = readFileSync(new URL("../../../../docs/testing/task-repetition-cases.md", import.meta.url), "utf8").split("\n")
      .filter(line => line.startsWith("| ") && !line.startsWith("| Calendar |"))
      .flatMap(line => { const [calendar, stores] = line.split("|").slice(1, 3).map(cell => cell.trim()); return changes.map(change => `${calendar} | ${stores!.split(" (")[0]} | ${change}`); });
    assert.equal(table.length, 24); assert.deepEqual(Object.keys(cases).sort(), [...table].sort());
    for (const [name, run] of Object.entries(cases)) {
      try { await run(); } catch (error) { if (error instanceof Error) error.message = `case ${name}: ${error.message}`; throw error; }
    }

    // Entries stuck before this change at the home: a refused row and never
    // attempted ones behind it all wait, and one discard drops them all.
    const stuck = await seed(daily);
    await accept(stuck.taskID, { recurrence: unwritable });
    await commit(stuck.taskID, { title: "One" }); await commit(stuck.taskID, { title: "Two" });
    const [old, ...behind] = await rows(stuck.taskID);
    assert.deepEqual([[old!.status, old!.errorCode], ...behind.map(row => [row.status, row.attempts])], [blocked, ["pending", 0], ["pending", 0]]);
    const shownAt = await revision(stuck.taskID);
    // A discard shown before the last edit drops nothing.
    assert.equal((await request("POST", `/api/v1/task-mutations/${stuck.taskID}/delivery/${old!.id}/discard-recurrence`, { expectedRevision: shownAt - 1 })).status, 409);
    assert.equal((await discard(stuck.taskID, old!.id)).status, 200);
    // An edit made on the revision the discard replaced is refused.
    assert.equal((await request("PATCH", `/api/v1/task-mutations/${stuck.taskID}`, { patch: { title: "Stale" }, expectedRevision: shownAt })).status, 409);
    assert.deepEqual((await rows(stuck.taskID)).map(row => row.status), Array(3).fill("not-needed"));
    assert.deepEqual([(await stored(stuck.taskID)).title, (await stored(stuck.taskID)).recurrence], ["Water", daily]);
    // A delete behind a refused change at the home, with edits waiting
    // between: it replaces them all and removes the task from the calendar.
    const removed = await seed(daily);
    await accept(removed.taskID, { recurrence: unwritable });
    assert.equal((await patchWaiting(removed.taskID, { title: "Between" })).status, 200);
    assert.equal((await viaApp(removed.taskID, "DELETE", `/api/v1/task-mutations/${removed.taskID}`, { expectedRevision: await revision(removed.taskID) })).status, 200);
    assert.deepEqual((await rows(removed.taskID)).map(row => [row.action, row.status]), [["update", "cancelled"], ["update", "cancelled"], ["delete", "completed"]]);
    assert.equal(resources.has(new URL(removed.href).pathname), false);
    // A refusal stopped after the change may have written: reading the
    // calendar cannot tell, so the discard drops it without a request and
    // the task keeps what it shows; the next pull at
    // the home takes the calendar's version whole.
    const unknown = await seed(daily);
    await accept(unknown.taskID, { recurrence: unwritable });
    await db.update(taskOutbox).set({ uncertain: true }).where(eq(taskOutbox.taskID, unknown.taskID));
    const shownBefore = await stored(unknown.taskID), requestsBefore = calendarRequests;
    assert.equal((await discard(unknown.taskID, (await rows(unknown.taskID))[0]!.id)).status, 200);
    assert.equal(calendarRequests, requestsBefore, "the discard sends nothing to the calendar");
    assert.deepEqual([(await rows(unknown.taskID))[0]!.status, (await rows(unknown.taskID))[0]!.errorCode], ["not-needed", "unconfirmed-discarded"]);
    assert.deepEqual([(await stored(unknown.taskID)).recurrence, (await stored(unknown.taskID)).revision], [shownBefore.recurrence, shownBefore.revision]);
    // Nor is one waiting behind the refusal whose outcome is unknown.
    const behindUnknown = await seed(daily);
    await accept(behindUnknown.taskID, { recurrence: unwritable });
    const [waitingRow] = await commit(behindUnknown.taskID, { title: "Sent?" });
    await db.update(taskOutbox).set({ uncertain: true }).where(eq(taskOutbox.id, waitingRow!.id));
    assert.equal((await discard(behindUnknown.taskID, (await rows(behindUnknown.taskID))[0]!.id)).status, 409);
    assert.deepEqual((await rows(behindUnknown.taskID)).map(row => row.status), ["blocked", "pending"]);

    // A refused CREATE: the calendar never received the task, so there is
    // no version to take back. Discard drops it without a request; the next
    // edit replaces it (a delete as well), and one that the calendar can
    // store is created there.
    const refusedCreate = async () => {
      const { calendarID } = await seed(""), id = randomUUID();
      const next = TaskSchema.parse({ id, creatorID: owner, calendarID, originCalendarID: calendarID, calendarIDs: [calendarID], revision: 1, title: "New", status: "needs-action", due: new Date("2026-10-19T16:00:00Z"), isAllDay: false, recurrence: unwritable, sequence: 0, percentComplete: 0, priority: 0 });
      const preparedDestinations = await prepareTaskWrites(next, [{ calendarID, action: "create" }]);
      await createTask({ id, creatorID: owner, calendarID, title: "New", status: "needs-action", due: next.due, isAllDay: false, recurrence: unwritable }, { actorID: owner, mutationID: randomUUID(), preparedDestinations });
      const [row] = await rows(id); await deliverTaskOutbox(row!.id, getAdapter);
      assert.deepEqual(await state(id, calendarID), blocked); assert.equal(writesTo(calendarID), 0);
      return { id, calendarID, row: row! };
    };
    const created = await refusedCreate();
    const shownCreate = await shown(created.id, created.calendarID);
    assert.deepEqual([shownCreate.reason, shownCreate.discardDrops], ["recurrence-unsupported", undefined]);
    assert.deepEqual(shownCreate.actions, ["drop"]);
    const dropped = await refusedCreate();
    assert.equal((await discard(dropped.id, dropped.row.id)).status, 200);
    assert.deepEqual(await state(dropped.id, dropped.calendarID), ["not-needed", "unconfirmed-discarded"]); assert.equal(writesTo(dropped.calendarID), 0);
    assert.equal((await stored(dropped.id)).recurrence, unwritable);
    assert.equal((await patchApp(created.id, { recurrence: null, title: "Plain new" })).status, 200);
    assert.deepEqual((await rows(created.id)).map(row => [row.action, row.status, row.errorCode]), [["create", "cancelled", "superseded-by-revision"], ["create", "completed", null]]);
    assert.equal(writesTo(created.calendarID), 1); assert.match(puts[puts.length - 1]!, /SUMMARY:Plain new/); assert.doesNotMatch(puts[puts.length - 1]!, /RRULE/);
    const deleted = await refusedCreate();
    assert.ok(await removeTask(deleted.id, { actorID: owner, mutationID: randomUUID(), expectedRevision: 1, expectedProviderReadRetiredGeneration: 0 }));
    assert.deepEqual((await rows(deleted.id)).map(row => [row.action, row.status]), [["create", "cancelled"]]); assert.equal(writesTo(deleted.calendarID), 0);

    // Two devices: a discard and an edit at the same moment end in one order.
    // Either the discard wins and the edit, made on the old revision, is
    // refused; or the edit queues first and the discard is refused as stale.
    for (let round = 0; round < 4; round++) {
      const race = await seed(daily);
      await accept(race.taskID, { recurrence: unwritable });
      const refusedRow = (await rows(race.taskID))[0]!, expectedRevision = await revision(race.taskID);
      const [discarded, edited] = await Promise.all([
        request("POST", `/api/v1/task-mutations/${race.taskID}/delivery/${refusedRow.id}/discard-recurrence`, { expectedRevision }),
        request("PATCH", `/api/v1/task-mutations/${race.taskID}`, { patch: { title: "Raced" }, expectedRevision }),
      ]);
      const after = await stored(race.taskID), statuses = (await rows(race.taskID)).map(row => row.status);
      if (discarded.status === 200) {
        assert.equal(edited.status, 409, `round ${round}`); assert.deepEqual([after.title, after.recurrence], ["Water", daily]); assert.ok(statuses.every(status => status === "not-needed"));
      } else {
        assert.deepEqual([discarded.status, edited.status], [409, 200], `round ${round}`); assert.deepEqual([after.title, after.recurrence], ["Raced", unwritable]);
        assert.deepEqual(statuses, ["blocked", "pending"]);
      }
    }
    // The same orders, step by step: an edit committed after the discard read
    // the calendar, and a pull that took a newer version meanwhile.
    const late = await seed(daily);
    await accept(late.taskID, { recurrence: unwritable });
    const lateRow = (await rows(late.taskID))[0]!, lateRevision = await revision(late.taskID);
    await commit(late.taskID, { title: "Late" });
    const calendarIDs = [late.calendarID], earlier = TaskSchema.parse({ ...await stored(late.taskID), revision: lateRevision, calendarIDs });
    await assert.rejects(() => discardTaskChangeFromCalendar(earlier, lateRow.id, late.calendarID), (error: unknown) => error instanceof TaskDiscardError && error.code === "stale");
    const [lateMapping] = await db.select().from(externalTasks).where(eq(externalTasks.taskID, late.taskID)), lateValues = await stored(late.taskID);
    await assert.rejects(() => discardRefusedTaskChange(late.taskID, lateRow.id, { revision: lateRevision + 1, etag: '"older"' }, {
      provider: "caldav", userID: owner, calendarID: late.calendarID, externalCalendarID: lateMapping!.externalCalendarID, externalTaskID: lateMapping!.externalTaskID,
      values: lateValues, local: {}, etag: '"read"', icalUid: lateMapping!.icalUid, scope: { sourceID: lateMapping!.externalCalendarLinkID!, accountID: account.id, providerAccessRevision: 0 } }),
    (error: unknown) => error instanceof TaskDiscardError && error.code === "stale");
    assert.deepEqual((await rows(late.taskID)).map(row => row.status), ["blocked", "pending"]);

    // Dates without a rule are a task's whole repetition: kept on import,
    // written on an edit and cleared at the provider.
    const dated = await seed("RDATE:20261025T160000Z");
    assert.equal(dated.stored.recurrence, "RDATE:20261025T160000Z");
    const datedEdit = await edit(await seed(""), { recurrence: "RDATE:20261025T160000Z" });
    assert.deepEqual(outcome(datedEdit), { status: "completed", code: null, writes: 1 }); assert.match(datedEdit.data, /RDATE:20261025T160000Z/);
    const cleared = await edit(dated, { recurrence: null });
    assert.deepEqual(outcome(cleared), { status: "completed", code: null, writes: 1 }); assert.doesNotMatch(cleared.data, /RDATE/);
    // A task imported before Musubi read dates without a rule: the task and
    // its baseline say it does not repeat, the calendar holds the dates.
    const rdate = "RDATE:20261025T160000Z";
    const oldImport = async (rule = rdate) => {
      const s = await seed(rule);
      await db.update(tasks).set({ recurrence: null }).where(eq(tasks.id, s.taskID));
      await db.update(externalTasks).set({ projectionBaseline: { ...await baselineOf(s.taskID), recurrence: null } }).where(and(eq(externalTasks.taskID, s.taskID), eq(externalTasks.calendarID, s.calendarID)));
      return { ...s, stored: await stored(s.taskID) };
    };
    // The next read of the unchanged resource heals it once: the dates come
    // in, with one revision and one fanout; reading it again, also with a
    // reader whose output differs, changes nothing.
    const healed = await oldImport(), healedMirror = await mirror(healed);
    assert.deepEqual(await state(healed.taskID, healedMirror), completed); assert.doesNotMatch((await mirrorData(healed.taskID, healedMirror))!, /RDATE/);
    const unchanged = data(healed.href), rowsBefore = (await rows(healed.taskID)).length;
    assert.equal(await pull(healed, unchanged, '"accepted"'), true);
    assert.deepEqual([(await stored(healed.taskID)).recurrence, await revision(healed.taskID), (await baselineOf(healed.taskID)).recurrence], [rdate, 3, rdate]);
    const fanout = (await rows(healed.taskID)).slice(rowsBefore);
    assert.deepEqual(fanout.map(row => row.calendarID), [healedMirror]);
    await deliverTaskOutbox(fanout[0]!.id, getAdapter);
    assert.deepEqual(await state(healed.taskID, healedMirror), blocked);
    for (const read of [unchanged, unchanged.replace(rdate, "RDATE:20261101T160000Z"), unchanged.replace(`${rdate}\r\n`, ""), unchanged.replace(rdate, "RDATE;VALUE=PERIOD:20261025T090000Z/PT1H")]) {
      assert.equal(await pull(healed, read, '"accepted"'), false);
      assert.deepEqual([(await stored(healed.taskID)).recurrence, await revision(healed.taskID), (await rows(healed.taskID)).length, (await baselineOf(healed.taskID)).recurrence], [rdate, 3, rowsBefore + 1, rdate]);
    }
    // A change still open for the task holds the heal back until it ends.
    const held = await seed(rdate);
    const [open] = await commit(held.taskID, { title: "Open" });
    await db.update(tasks).set({ recurrence: null }).where(eq(tasks.id, held.taskID));
    await db.update(externalTasks).set({ projectionBaseline: { ...await baselineOf(held.taskID), recurrence: null } }).where(eq(externalTasks.taskID, held.taskID));
    assert.equal(await pull(held, data(held.href), '"accepted"'), false);
    assert.deepEqual([(await stored(held.taskID)).recurrence, (await baselineOf(held.taskID)).recurrence], [null, null]);
    await db.update(taskOutbox).set({ status: "cancelled" }).where(eq(taskOutbox.id, open!.id));
    assert.equal(await pull(held, data(held.href), '"accepted"'), true);
    assert.equal((await stored(held.taskID)).recurrence, rdate);
    // An edit made before that read: the edit's own read heals the task and
    // the edit is refused as made on an older revision, so the user sees the
    // dates first (review of 9d3b7a0, #3). Nothing is written or queued.
    const typed = await oldImport(), typedWrites = puts.length;
    const first = await patchApp(typed.taskID, { title: "Typed" });
    assert.deepEqual([first.status, first.body.code], [409, "task-source-changed"]);
    assert.deepEqual([(await stored(typed.taskID)).title, (await stored(typed.taskID)).recurrence, await revision(typed.taskID), (await rows(typed.taskID)).length, puts.length], ["Water", rdate, 2, 0, typedWrites]);
    assert.equal((await patchApp(typed.taskID, { title: "Typed" })).status, 200);
    assert.deepEqual(await state(typed.taskID, typed.calendarID), completed); assert.ok(data(typed.href).includes("SUMMARY:Typed") && data(typed.href).includes(rdate), data(typed.href));
    // The preparation itself refuses, whoever calls it.
    const prepared = await oldImport();
    await assert.rejects(() => prepareTaskWrites(TaskSchema.parse({ ...prepared.stored, title: "Typed", revision: 2, calendarIDs: [prepared.calendarID] }), [{ calendarID: prepared.calendarID, action: "update" }]),
      (error: unknown) => error instanceof TaskSourceChangedError);
    assert.equal((await stored(prepared.taskID)).recurrence, rdate);
    // Setting a rule: refused once, then the rule replaces the dates the
    // user now sees, without a conflict.
    const ruled = await oldImport();
    assert.equal((await patchApp(ruled.taskID, { recurrence: daily })).status, 409);
    assert.equal((await patchApp(ruled.taskID, { recurrence: daily })).status, 200);
    assert.deepEqual(await state(ruled.taskID, ruled.calendarID), completed); assert.match(data(ruled.href), /RRULE:FREQ=DAILY;COUNT=3/); assert.doesNotMatch(data(ruled.href), /RDATE/);
    // An all-day switch keeps the dates, as dates, on the v1 writer, on the
    // legacy writer and with an EXRULE that sends it to the legacy writer
    // (review of 9d3b7a0, #1).
    for (const [rule, encoder] of [[rdate, true], [rdate, false], [`${rdate}\nEXRULE:FREQ=DAILY;COUNT=1`, true]] as const) {
      config.api.syncOperationV1EncoderEnabled = encoder;
      try {
        const day = await oldImport(rule);
        assert.equal((await patchApp(day.taskID, allDay)).status, 409);
        assert.equal((await patchApp(day.taskID, allDay)).status, 200);
        assert.deepEqual(await state(day.taskID, day.calendarID), completed, `${rule} ${encoder}`);
        assert.ok(data(day.href).includes("DUE;VALUE=DATE:20261019") && data(day.href).includes("RDATE;VALUE=DATE:20261025"), data(day.href));
      } finally { config.api.syncOperationV1EncoderEnabled = true; }
    }
    // Exclusions alone exclude nothing: no repetition (review of 9d3b7a0, #5).
    assert.equal((await seed("EXDATE:20261025T160000Z")).stored.recurrence, null);
    // A date Musubi cannot read keeps the task, the calendar and the line:
    // the line is kept as stored and an edit beside it is written
    // (review of 9d3b7a0, #2).
    const period = "RDATE;VALUE=PERIOD:20261025T090000Z/PT1H", malformedDate = "RDATE:2026XX25T160000Z";
    const objects = [rdate, period, `${daily}\n${period}`, malformedDate, ""].map((rule, n) => ({ url: `${origin}/dav/home/batch/${n}.ics`, etag: `"${n}"`,
      data: ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Owned fixture//EN", "BEGIN:VTODO", `UID:batch-${n}`, "DTSTAMP:20260901T000000Z", "SUMMARY:Water", "DUE:20261019T160000Z", ...rule.split("\n").filter(Boolean), "END:VTODO", "END:VCALENDAR", ""].join("\r\n") }));
    const batch = normalizedObjectChanges(objects, new Set());
    assert.deepEqual(batch.map(change => change.kind === "task" ? change.data.recurrence : change.kind), [rdate, period, `${daily}\n${period}`, malformedDate, null]);
    for (const rule of [period, `${daily}\n${period}`]) {
      const kept = await seed(rule), renamedKept = await edit(kept, { title: "Renamed" });
      assert.deepEqual(outcome(renamedKept), { status: "completed", code: null, writes: 1 }, rule);
      assert.ok(renamedKept.data.includes("SUMMARY:Renamed") && renamedKept.data.includes(period), renamedKept.data);
    }
    // Google and Microsoft: a second read of the same version changes
    // nothing either, whatever it carries.
    const msAccount = randomUUID();
    await db.insert(authAccount).values({ id: randomUUID(), userId: owner, providerId: "microsoft", accountId: msAccount, scope: "Tasks.ReadWrite",
      accessToken: "fixture.access", refreshToken: "fixture.refresh", accessTokenExpiresAt: new Date(Date.now() + 3_600_000) });
    for (const provider of ["google", "microsoft"] as const) {
      const g = await seedGoogle();
      if (provider === "microsoft") {
        const [link] = await db.update(externalCalendars).set({ provider, accountID: msAccount, externalCalendarID: `ms-list-${g.calendarID}` }).where(eq(externalCalendars.calendarID, g.calendarID)).returning();
        await db.update(externalTasks).set({ provider, accountID: msAccount, externalCalendarID: link!.externalCalendarID, projectionBaseline: { title: "Water", recurrence: null } }).where(eq(externalTasks.taskID, g.taskID));
      }
      const [mapping] = await db.select().from(externalTasks).where(eq(externalTasks.taskID, g.taskID));
      const [link] = await db.select().from(externalCalendars).where(eq(externalCalendars.calendarID, g.calendarID));
      const values = { ...await stored(g.taskID), title: "Remote", recurrence: rdate };
      const read = (etag: string) => upsertExternalTask(provider, owner, g.calendarID, link!.externalCalendarID, mapping!.externalTaskID, values, etag, null, undefined,
        { sourceID: link!.id, accountID: link!.accountID, providerAccessRevision: link!.providerAccessRevision }, { ...mapping!.projectionBaseline as Record<string, unknown>, title: "Remote", recurrence: rdate });
      assert.equal(await read(mapping!.etag!), false, provider);
      assert.deepEqual([(await stored(g.taskID)).title, await revision(g.taskID)], ["Water", 1], provider);
      assert.equal(await read('"changed"'), true, provider);
      const after = await revision(g.taskID);
      assert.equal(await read('"changed"'), false, provider);
      assert.deepEqual([(await stored(g.taskID)).title, await revision(g.taskID), (await rows(g.taskID)).length], ["Remote", after, 0], provider);
    }
    // Migration 0091 resets the cursor of each CalDAV calendar with tasks,
    // once, so the next read is a full one that heals every old import.
    const reset = await seed(""), google = await seedGoogle(), eventsOnly = await seed("");
    await db.update(externalCalendars).set({ cursor: "token" }).where(inArray(externalCalendars.calendarID, [reset.calendarID, google.calendarID, eventsOnly.calendarID]));
    await db.update(externalCalendars).set({ supportsTasks: false, supportsEvents: true }).where(eq(externalCalendars.calendarID, eventsOnly.calendarID));
    const migration = readFileSync(new URL("../../../../packages/db/drizzle/0091_caldav_task_dates_reread.sql", import.meta.url), "utf8");
    const rolledBack = new Error("roll back");
    await assert.rejects(() => db.transaction(async tx => {
      const cursors = async () => (await tx.select().from(externalCalendars).where(inArray(externalCalendars.calendarID, [reset.calendarID, google.calendarID, eventsOnly.calendarID])).orderBy(asc(externalCalendars.calendarID)))
        .map(row => [row.calendarID, row.cursor, row.checkpointRevision]);
      const before = await cursors();
      await tx.execute(sql.raw(migration));
      assert.deepEqual(await cursors(), before.map(([calendarID, cursor, checkpoint]) => calendarID === reset.calendarID ? [calendarID, null, (checkpoint as number) + 1] : [calendarID, cursor, checkpoint]));
      throw rolledBack;
    }), (error: unknown) => error === rolledBack);
    console.log("CalDAV task recurrence delivery: the home calendar decides an edit, a linked calendar only blocks its own copy, a discard takes the calendar's version and drops the waiting edits, a refused create is replaced by the next edit, an unimported EXRULE kept, a task imported without its dates healed once: OK");
  } finally {
    await reader.cancel();
    api.closeAllConnections(); await new Promise<void>(resolve => api.close(() => resolve()));
    globalThis.fetch = originalFetch;
    await db.delete(taskOutbox).where(eq(taskOutbox.userID, owner));
    await db.delete(user).where(eq(user.id, owner));
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}
main().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
