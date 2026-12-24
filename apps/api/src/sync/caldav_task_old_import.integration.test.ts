import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { and, asc, eq } from "drizzle-orm";
import { TaskSchema, type Task } from "@musubi/types";
import { db, user, calendars, calendarMembers, calendarTasks, tasks, externalCalendars, externalTasks, taskOutbox, saveCaldavAccount, createTask, updateTask, removeTask, linkTask,
  upsertExternalTask, getTaskDeliveryStatus, requestTaskDeliveryRetry } from "@musubi/db";
import { config } from "@musubi/config";
import { icalToNormalizedTask } from "./adapters/caldav";
import { canonicalTaskProjection } from "./task_write";
import { discardTaskChangeFromCalendar, getAdapter, prepareTaskWrites } from "./engine";
import { deliverTaskOutbox } from "./task_delivery";
import { encryptSecret } from "./crypto";

// A task imported before Musubi read a VTODO's dates without a rule keeps
// `recurrence: null` while its calendar holds the dates. Every change to such
// a task ends written, healed, or refused with a reason and an exit, whatever
// the task's state, the change, when it was queued and the calendar: the
// table in docs/testing/task-old-import-cases.md, one run per cell. A cell
// ending with a change waiting without an exit fails.
async function main() {
  assert.equal(process.env.ENVIRONMENT, "test", "Use a disposable test database");
  const owner = `caldav-old-import-${randomUUID()}`;
  const resources = new Map<string, { data: string; etag: string }>();
  // Calendars that are down, and resources served as the reader before this
  // change saw them (without the dates, the same etag).
  const down = new Set<string>(), oldView = new Set<string>();
  let writes = 0;
  // Runs once after the next write to this path lands, before its response.
  let afterWrite: { path: string; run: () => Promise<unknown> } | undefined;
  const xmlEscape = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const served = (path: string) => { const resource = resources.get(path)!; return oldView.has(path) ? { ...resource, data: resource.data.replace(/RDATE[^\r\n]*\r\n/g, "") } : resource; };
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url!, "http://fixture.test"), method = req.method!;
      let body = ""; for await (const chunk of req) body += chunk;
      if ([...down].some(prefix => url.pathname.startsWith(prefix))) { res.writeHead(503); return res.end(); }
      const xml = (href: string, props: string) => { res.writeHead(207, { "content-type": "application/xml" }); res.end(`<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:response><d:href>${xmlEscape(href)}</d:href><d:propstat><d:prop>${props}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`); };
      if (method === "PROPFIND") return xml(url.pathname, body.includes("current-user-principal") ? "<d:current-user-principal><d:href>/dav/principal/</d:href></d:current-user-principal>"
        : body.includes("calendar-home-set") ? "<c:calendar-home-set><d:href>/dav/home/</d:href></c:calendar-home-set>"
        : body.includes("current-user-privilege-set") ? "<d:current-user-privilege-set><d:privilege><d:all/></d:privilege></d:current-user-privilege-set>"
        : "<d:resourcetype><d:collection/><c:calendar/></d:resourcetype>");
      if (method === "REPORT") {
        const href = new URL(/<(?:\w+:)?href[^>]*>([^<]+)<\/(?:\w+:)?href>/.exec(body)![1]!, "http://fixture.test").pathname;
        if (!resources.has(href)) { res.writeHead(207, { "content-type": "application/xml" }); return res.end(`<d:multistatus xmlns:d="DAV:"><d:response><d:href>${xmlEscape(href)}</d:href><d:status>HTTP/1.1 404 Not Found</d:status></d:response></d:multistatus>`); }
        const resource = served(href);
        return xml(href, `<d:getetag>${xmlEscape(resource.etag)}</d:getetag><c:calendar-data>${xmlEscape(resource.data)}</c:calendar-data>`);
      }
      const resource = resources.get(url.pathname);
      if (method === "GET") {
        if (!resource) { res.writeHead(404); return res.end(); }
        const shown = served(url.pathname);
        res.writeHead(200, { "content-type": "text/calendar", etag: shown.etag }); return res.end(shown.data);
      }
      if (method === "DELETE") {
        if (!resource) { res.writeHead(404); return res.end(); }
        assert.equal(req.headers["if-match"], resource.etag); resources.delete(url.pathname); writes++; res.writeHead(204); return res.end();
      }
      assert.equal(method, "PUT");
      if (resource) assert.equal(req.headers["if-match"], resource.etag); else assert.equal(req.headers["if-none-match"], "*");
      writes++; resources.set(url.pathname, { data: body, etag: `"w${writes}"` });
      if (afterWrite?.path === url.pathname) { const { run } = afterWrite; afterWrite = undefined; await run(); }
      res.writeHead(resource ? 204 : 201, { etag: `"w${writes}"` }); return res.end();
    } catch (error) { res.writeHead(500); res.end(String(error)); }
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    assert.equal(new URL(input instanceof Request ? input.url : String(input)).origin, origin, "no live provider");
    return originalFetch(input, init);
  };
  await db.insert(user).values({ id: owner, name: "CalDAV old import", email: `${owner}@federated.invalid`, isExternal: true });
  try {
    const account = await saveCaldavAccount(owner, `${origin}/dav/`, "fixture", encryptSecret("fixture"));
    const rdate = "RDATE:20261025T160000Z", daily = "RRULE:FREQ=DAILY;COUNT=3", unwritable = `${daily}\nRDATE;VALUE=PERIOD:20261025T090000Z/PT1H`;
    const ics = (uid: string, lines: string[]) => ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Owned fixture//EN", "BEGIN:VTODO", `UID:${uid}`, "DTSTAMP:20260901T000000Z", "SUMMARY:Water", "DUE:20261019T160000Z", ...lines, "END:VTODO", "END:VCALENDAR", ""].join("\r\n");
    const collectionOf = (calendarID: string) => `/dav/home/${calendarID}/`;
    const calendar = async (name: string) => {
      const calendarID = randomUUID();
      await db.insert(calendars).values({ id: calendarID, creatorID: owner, name, color: "#112233" });
      await db.insert(calendarMembers).values({ calendarID, userID: owner, role: "owner" });
      const [source] = await db.insert(externalCalendars).values({ calendarID, provider: "caldav", userID: owner, accountID: account.id, externalCalendarID: `${origin}${collectionOf(calendarID)}`, supportsEvents: false, supportsTasks: true }).returning();
      return { calendarID, source: source! };
    };
    // An old import: the calendar holds the dates, the task and its baseline
    // say it does not repeat.
    const oldImport = async (lines = [rdate]) => {
      const { calendarID, source } = await calendar("Tasks"), taskID = randomUUID(), uid = `native-${taskID}`, href = `${origin}${collectionOf(calendarID)}${uid}.ics`;
      const data = ics(uid, lines);
      resources.set(new URL(href).pathname, { data, etag: '"accepted"' });
      const parsed = icalToNormalizedTask({ url: href, etag: '"accepted"', data })!;
      await db.insert(tasks).values({ id: taskID, creatorID: owner, calendarID, originCalendarID: calendarID, revision: 1, title: parsed.title, status: parsed.status, due: parsed.due ?? null, isAllDay: false, sequence: parsed.sequence, recurrence: null });
      await db.insert(calendarTasks).values({ taskID, calendarID });
      await db.insert(externalTasks).values({ taskID, calendarID, provider: "caldav", externalCalendarID: source.externalCalendarID, externalTaskID: href, etag: '"accepted"', icalUid: uid,
        accountID: account.id, externalCalendarLinkID: source.id, providerAccessRevision: source.providerAccessRevision, projectionBaseline: { ...canonicalTaskProjection(parsed), recurrence: null }, acceptedRevision: 1 });
      return { taskID, calendarID, href, path: new URL(href).pathname };
    };
    type Seeded = Awaited<ReturnType<typeof oldImport>>;
    const stored = async (taskID: string) => (await db.select().from(tasks).where(eq(tasks.id, taskID)))[0]!;
    const calendarIDsOf = async (taskID: string) => (await db.select({ calendarID: calendarTasks.calendarID }).from(calendarTasks).where(eq(calendarTasks.taskID, taskID))).map(row => row.calendarID);
    const taskOf = async (taskID: string) => TaskSchema.parse({ ...await stored(taskID), calendarIDs: await calendarIDsOf(taskID) });
    const rows = (taskID: string) => db.select().from(taskOutbox).where(eq(taskOutbox.taskID, taskID)).orderBy(asc(taskOutbox.createdAt), asc(taskOutbox.position));
    const mappingAt = async (taskID: string, calendarID: string) => (await db.select().from(externalTasks).where(and(eq(externalTasks.taskID, taskID), eq(externalTasks.calendarID, calendarID))))[0];
    const options = async (taskID: string) => ({ actorID: owner, mutationID: randomUUID(), expectedRevision: (await stored(taskID)).revision, expectedProviderReadRetiredGeneration: 0 });
    // The handlers' order: prepare every destination, then commit.
    const edit = async (taskID: string, patch: Partial<Task>) => {
      const current = await taskOf(taskID), next = TaskSchema.parse({ ...current, ...patch, revision: current.revision! + 1 });
      const preparedDestinations = await prepareTaskWrites(next, current.calendarIDs!.map(calendarID => ({ calendarID, action: "update" as const })));
      assert.ok(await updateTask(taskID, patch, { ...await options(taskID), preparedDestinations }));
    };
    const remove = async (taskID: string) => {
      const current = await taskOf(taskID);
      const preparedDestinations = await prepareTaskWrites(current, current.calendarIDs!.map(calendarID => ({ calendarID, action: "delete" as const })));
      assert.ok(await removeTask(taskID, { ...await options(taskID), preparedDestinations }));
    };
    const link = async (taskID: string, calendarID: string) => {
      const current = await taskOf(taskID), next = TaskSchema.parse({ ...current, calendarIDs: [...current.calendarIDs!, calendarID] });
      const preparedDestinations = await prepareTaskWrites(next, [{ calendarID, action: "create" }]);
      assert.ok(await linkTask(taskID, calendarID, { ...await options(taskID), preparedDestinations }));
    };
    const create = async (calendarID: string) => {
      const id: string = randomUUID(), values = { id, creatorID: owner, calendarID, title: "New", status: "needs-action" as const, due: new Date("2026-10-19T16:00:00Z"), isAllDay: false, recurrence: unwritable };
      const next = TaskSchema.parse({ ...values, originCalendarID: calendarID, calendarIDs: [calendarID], revision: 1, sequence: 0, percentComplete: 0, priority: 0 });
      await createTask(values, { actorID: owner, mutationID: randomUUID(), preparedDestinations: await prepareTaskWrites(next, [{ calendarID, action: "create" }]) });
      return id;
    };
    // Every delivery that can run now, as the worker runs them.
    const deliverAll = async (taskID: string) => {
      for (let pass = 0; pass < 4; pass++)
        for (const row of await rows(taskID)) if (["pending", "retry"].includes(row.status)) await deliverTaskOutbox(row.id, getAdapter);
    };
    // A read of the home resource as the sync engine applies it.
    const pull = async (seeded: Seeded) => {
      const resource = resources.get(seeded.path);
      if (!resource) return false;
      const [source] = await db.select().from(externalCalendars).where(eq(externalCalendars.calendarID, seeded.calendarID));
      const task = icalToNormalizedTask({ url: seeded.href, etag: resource.etag, data: resource.data })!;
      const values = { title: task.title, description: task.description, status: task.status, start: task.start, due: task.due, isAllDay: task.isAllDay, completedAt: task.completedAt,
        percentComplete: task.percentComplete, priority: task.priority, recurrence: task.recurrence, relatedTo: task.relatedTo, sequence: task.sequence, url: task.url };
      return upsertExternalTask("caldav", owner, seeded.calendarID, source!.externalCalendarID, seeded.href, values, resource.etag, task.icalUid ?? null, undefined,
        { sourceID: source!.id, accountID: source!.accountID, providerAccessRevision: source!.providerAccessRevision }, canonicalTaskProjection(task));
    };
    // When the change is queued: by the release before this change (its
    // reader saw no dates; the v1 encoder off, so the legacy writer runs),
    // while the calendar is down (no read, so no heal before the commit), or
    // after the read healed the task.
    const queued = async <T,>(time: string, paths: { resource?: string; collection: string }, run: () => Promise<T>) => {
      if (time === "before the upgrade") { config.api.syncOperationV1EncoderEnabled = false; if (paths.resource) oldView.add(paths.resource); }
      if (time === "before the heal") down.add(paths.collection);
      try { return await run(); } finally { config.api.syncOperationV1EncoderEnabled = true; oldView.clear(); down.clear(); }
    };
    const done = ["completed", "not-needed", "cancelled"];
    const effect: Record<string, RegExp> = { "title edit": /SUMMARY:Edited/, "rule edit": /RRULE:FREQ=DAILY;COUNT=3/, complete: /STATUS:COMPLETED/, "all-day": /DUE;VALUE=DATE:20261019/, exit: /SUMMARY:Exit/ };
    const refusals = ["task-recurrence-projection-unsupported", "task-unseen-dates"];
    const pathOf = (href: string) => new URL(href).pathname;
    // The end of one calendar, in the table's words. A change still open
    // must be refused with a reason the user sees; anything else is waiting
    // without an exit and fails.
    const endAt = async (taskID: string, calendarID: string, op: string) => {
      const open = (await rows(taskID)).filter(row => row.calendarID === calendarID && !done.includes(row.status));
      for (const row of open) assert.ok(row.status === "blocked" && refusals.includes(row.errorCode ?? ""), `waiting without an exit: ${row.action} ${row.status} ${row.errorCode}`);
      if (open.length) {
        const shown = (await getTaskDeliveryStatus(owner, taskID)).targets.find(target => target.calendarId === calendarID)!;
        assert.equal(shown.status, "blocked"); return `refused ${shown.action} (${shown.reason})`;
      }
      const mapping = await mappingAt(taskID, calendarID), resource = mapping && resources.get(pathOf(mapping.externalTaskID));
      if (!resource) return op.includes("delete") ? "deleted" : "none";
      if (effect[op]) assert.match(resource.data, effect[op]!, `${op} written`);
      const rule = /RRULE/.test(resource.data), dates = /RDATE/.test(resource.data);
      return [effect[op] ? "written" : "unchanged", rule && dates ? "rule and dates" : rule ? "rule" : dates ? "dates kept" : "no dates"].join(", ");
    };
    // An all-day task keeps the instants of its dates and reads them by day,
    // as the calendar writes them; so they are compared by day.
    const canonical = (value: string | null | undefined, allDay = false) => value
      ? value.split("\n").filter(Boolean).map(line => allDay && /^(?:RDATE|EXDATE)/.test(line) ? line.replace(/(\d{8})T\d{6}Z?/g, "$1") : line).sort().join("\n") : null;
    // After one more read, Musubi and the calendars agree and nothing waits:
    // the task (title, status, due, all-day, repetition, deletion) and the
    // home's stored state are what the home calendar holds, a linked copy
    // holds the task, and a resource never mixes a DATE due with DATE-TIME dates.
    const agree = async (s: Seeded, copies: Map<string, string>, label: string) => {
      await pull(s); await deliverAll(s.taskID);
      assert.deepEqual((await rows(s.taskID)).filter(row => !done.includes(row.status)).map(row => `${row.action} ${row.status} ${row.errorCode}`), [], `${label}: nothing waits`);
      const task = await stored(s.taskID), resource = resources.get(s.path), mapping = await mappingAt(s.taskID, s.calendarID);
      if (!resource) {
        assert.ok(task.deletedAt, `${label}: a task gone from the calendar is deleted`);
        assert.equal(mapping, undefined, `${label}: no stored state of a deleted task`);
        for (const [calendarID, copy] of copies) assert.equal(resources.get(copy), undefined, `${label}: the copy in ${calendarID} is deleted`);
        return task;
      }
      assert.equal(task.deletedAt, null, `${label}: the calendar holds the task`);
      for (const data of [resource.data, ...[...copies.values()].map(copy => resources.get(copy)?.data ?? "")])
        if (/DUE;VALUE=DATE:/.test(data)) assert.doesNotMatch(data, /^(?:RDATE|EXDATE)(?![^:\r\n]*VALUE=DATE)[^:\r\n]*:[^\r\n]*T\d{6}/m, `${label}: no DATE-TIME dates beside a DATE due`);
      const native = icalToNormalizedTask({ url: s.href, etag: resource.etag, data: resource.data })!;
      assert.deepEqual({ title: task.title, status: task.status, due: task.due?.toISOString() ?? null, allDay: task.isAllDay, rule: canonical(task.recurrence, task.isAllDay) },
        { title: native.title, status: native.status, due: native.due?.toISOString() ?? null, allDay: native.isAllDay, rule: canonical(native.recurrence, native.isAllDay) }, `${label}: the task is the calendar's`);
      assert.deepEqual(mapping?.projectionBaseline, canonicalTaskProjection(native), `${label}: the stored state is the calendar's`);
      assert.equal(mapping?.etag, resource.etag, `${label}: the stored etag is the calendar's`);
      for (const [calendarID, copy] of copies) {
        const held = resources.get(copy);
        assert.ok(held, `${label}: ${calendarID} holds a copy`);
        const mirrored = icalToNormalizedTask({ url: `${origin}${copy}`, etag: held.etag, data: held.data })!;
        assert.deepEqual([mirrored.title, mirrored.status, mirrored.recurrence ?? null], [task.title, task.status, null], `${label}: the copy in ${calendarID} is the task, without a repetition`);
      }
      return task;
    };
    const copiesOf = async (taskID: string, calendarIDs: string[]) => new Map((await Promise.all(calendarIDs.map(async calendarID => [calendarID, await mappingAt(taskID, calendarID)] as const)))
      .filter(([, mapping]) => mapping).map(([calendarID, mapping]) => [calendarID, pathOf(mapping!.externalTaskID)]));
    // The exits: a change made without the calendar's dates is applied for
    // the dates shown; a refused new task is replaced by an edit that removes
    // its repetition; a linked calendar gets the task once it no longer repeats.
    const exit = async (taskID: string, calendarID: string, home: boolean) => {
      const refused = (await rows(taskID)).find(row => row.calendarID === calendarID && row.status === "blocked")!;
      if (refused.errorCode === "task-unseen-dates") await requestTaskDeliveryRetry(owner, taskID, refused.id);
      else await edit(taskID, home ? { recurrence: null, title: "Exit" } : { recurrence: null });
      await deliverAll(taskID);
      const end = await endAt(taskID, calendarID, refused.errorCode === "task-unseen-dates" ? "rule edit" : home ? "exit" : "repetition off");
      assert.ok(!end.startsWith("refused") && end !== "none", `exit of ${calendarID}: ${end}`);
      return refused.errorCode === "task-unseen-dates" ? "applied, written" : home ? "edit written" : "repetition removed, written";
    };

    const runCell = async (place: string, state: string, op: string) => {
      const home = place === "CalDAV home", time = state.split(", queued ")[1] ?? "after the heal";
      const s = await oldImport(), paths = { resource: s.path, collection: collectionOf(s.calendarID) };
      if (state.startsWith("healed")) assert.equal(await pull(s), true);
      let mirror: string | undefined;
      if (!home) {
        mirror = (await calendar("Mirror")).calendarID;
        if (op !== "create refused before") { await link(s.taskID, mirror); await deliverAll(s.taskID); }
      }
      let taskID: string = s.taskID;
      const target = home ? s.calendarID : mirror!;
      if (op === "create refused before") {
        if (home) taskID = await queued(time, { collection: collectionOf(s.calendarID) }, () => create(s.calendarID));
        else await queued(time, { collection: collectionOf(mirror!) }, () => link(s.taskID, mirror!));
      } else if (op === "rule edit, delete") await queued(time, paths, async () => { await edit(s.taskID, { recurrence: daily }); await remove(s.taskID); });
      else if (op === "delete after refused rule") {
        await queued(time, paths, () => edit(s.taskID, { recurrence: daily }));
        await deliverAll(s.taskID);
        await queued(time, paths, () => remove(s.taskID));
      } else await queued(time, paths, () => op === "delete" ? remove(s.taskID) : edit(s.taskID, op === "title edit" ? { title: "Edited" } : op === "rule edit" ? { recurrence: daily } : op === "all-day" ? { isAllDay: true, due: new Date("2026-10-19T00:00:00.000Z") } : { status: "completed" }));
      // A read while a change waits at the home: the heal is held back. A
      // new task or a link waits elsewhere, so the old import heals.
      if (state.startsWith("heal waiting") && op !== "create refused before") {
        assert.equal(await pull(s), false);
        assert.doesNotMatch(String((await stored(s.taskID)).recurrence), /RDATE/);
      }
      await deliverAll(taskID);
      // The next read, and what it hands on.
      await pull(s); await deliverAll(s.taskID);
      const parts = [await endAt(taskID, target, op)];
      const task = await stored(s.taskID);
      if (!task.deletedAt && /RDATE/.test(resources.get(s.path)?.data ?? "") && task.recurrence?.includes("RDATE")) parts.push("healed");
      const homeEnd = !home && await mappingAt(s.taskID, s.calendarID) && op !== "create refused before" ? await endAt(s.taskID, s.calendarID, op) : undefined;
      if (homeEnd) parts.push(`home ${homeEnd}`);
      // The home's exit first: a change waiting at the home goes before the
      // edit that ends the mirror's refusal.
      const homeExit = homeEnd?.startsWith("refused") ? `home exit: ${await exit(s.taskID, s.calendarID, true)}` : undefined;
      if (homeExit) parts.push(homeExit);
      if (parts[0]!.startsWith("refused")) parts.push(`exit: ${await exit(taskID, target, home)}`);
      // Then both sides agree after one more read, and a second change
      // reaches every calendar.
      const label = `${place} | ${state} | ${op}`, mirrors = mirror ? [mirror] : [];
      const subject = taskID === s.taskID ? s : null;
      if (subject) {
        const after = await agree(s, await copiesOf(s.taskID, mirrors), `${label}, first`);
        if (!after.deletedAt) {
          await edit(s.taskID, { title: "Second" }); await deliverAll(s.taskID);
          const copies = await copiesOf(s.taskID, mirrors);
          await agree(s, copies, `${label}, second`);
          assert.match(resources.get(s.path)!.data, /SUMMARY:Second/, `${label}: the second change is at the home`);
          for (const copy of copies.values()) assert.match(resources.get(copy)!.data, /SUMMARY:Second/, `${label}: the second change is in the copy`);
        }
      } else {
        // A new task beside the old import: the old import heals on its own.
        await agree(s, new Map(), `${label}, old import`);
        assert.match(String((await stored(s.taskID)).recurrence), /RDATE/, `${label}: the old import heals`);
        const fresh = await stored(taskID), freshMapping = await mappingAt(taskID, s.calendarID), held = freshMapping && resources.get(pathOf(freshMapping.externalTaskID));
        assert.ok(held, `${label}: the new task reached its calendar`);
        assert.match(held.data, /SUMMARY:Exit/); assert.doesNotMatch(held.data, /RRULE|RDATE/);
        assert.deepEqual([fresh.title, fresh.recurrence, freshMapping.etag], ["Exit", null, held.etag]);
      }
      return parts.join("; ");
    };

    const doc = readFileSync(new URL("../../../../docs/testing/task-old-import-cases.md", import.meta.url), "utf8");
    const [header, , ...lines] = doc.split("\n").filter(line => line.startsWith("| "));
    const ops = header!.split("|").slice(3, -1).map(cell => cell.trim());
    assert.deepEqual(ops, ["title edit", "rule edit", "all-day", "complete", "delete", "rule edit, delete", "delete after refused rule", "create refused before"]);
    const seen: string[] = [], mismatches: string[] = [];
    for (const line of lines) {
      const [place, state, ...cells] = line.split("|").slice(1, -1).map(cell => cell.trim());
      seen.push(`${place} | ${state}`);
      for (const [n, op] of ops.entries()) {
        let observed: string;
        try { observed = await runCell(place!, state!, op); } catch (error) { console.error(`In cell ${place} | ${state} | ${op}`); throw error; }
        if (observed !== cells[n]) mismatches.push(`${place} | ${state} | ${op}: table "${cells[n]}", observed "${observed}"`);
      }
    }
    assert.deepEqual(seen, ["CalDAV home", "CalDAV mirror"].flatMap(place => ["healed, queued after the heal", "not healed, queued before the upgrade", "not healed, queued before the heal",
      "heal waiting, queued before the upgrade", "heal waiting, queued before the heal"].map(state => `${place} | ${state}`)));
    assert.deepEqual(mismatches, []);
    // A mirror whose stored state never read the dates its copy holds (the
    // dates added with the same etag), of a home task without them: an edit
    // is no conflict there and keeps them, and the home is written too.
    const m = await oldImport([]), mirrorID = (await calendar("Mirror")).calendarID;
    await link(m.taskID, mirrorID); await deliverAll(m.taskID);
    const copy = new URL((await mappingAt(m.taskID, mirrorID))!.externalTaskID).pathname, before = resources.get(copy)!;
    resources.set(copy, { ...before, data: before.data.replace("END:VTODO", `${rdate}\r\nEND:VTODO`) });
    await edit(m.taskID, { title: "Edited" }); await deliverAll(m.taskID);
    assert.deepEqual((await rows(m.taskID)).map(row => row.status).filter(status => !done.includes(status)), []);
    assert.match(resources.get(copy)!.data, /SUMMARY:Edited[\s\S]*RDATE:20261025T160000Z|RDATE:20261025T160000Z[\s\S]*SUMMARY:Edited/);
    assert.match(resources.get(m.path)!.data, /SUMMARY:Edited/);
    // A pull reads the edit's own write, with the dates, before its
    // acknowledgement: that read is the write read back, so the edit ends,
    // and the next read shows the dates.
    {
      const s = await oldImport();
      await queued("before the heal", { resource: s.path, collection: collectionOf(s.calendarID) }, () => edit(s.taskID, { title: "Edited" }));
      afterWrite = { path: s.path, run: () => pull(s) };
      await deliverAll(s.taskID);
      assert.equal(afterWrite, undefined, "the pull ran between the write and its acknowledgement");
      assert.deepEqual((await rows(s.taskID)).map(row => `${row.status} ${row.errorCode}`), ["completed null"], "pulled before the acknowledgement");
      await agree(s, new Map(), "pulled before the acknowledgement");
    }
    // The second change after an edit delivered while the dates were unread
    // and the read that healed the task: each reaches the calendar.
    const second: Record<string, [(taskID: string) => Promise<void>, (data: string | undefined) => void]> = {
      title: [id => edit(id, { title: "Second" }), data => assert.match(data!, /SUMMARY:Second[\s\S]*RDATE:20261025T160000Z|RDATE:20261025T160000Z[\s\S]*SUMMARY:Second/)],
      complete: [id => edit(id, { status: "completed" }), data => { assert.match(data!, /STATUS:COMPLETED/); assert.match(data!, /RDATE:20261025T160000Z/); }],
      "repetition off": [id => edit(id, { recurrence: null }), data => { assert.match(data!, /SUMMARY:Edited/); assert.doesNotMatch(data!, /RDATE|RRULE/); }],
      delete: [id => remove(id), data => assert.equal(data, undefined)],
    };
    for (const [name, [change, check]] of Object.entries(second)) {
      const s = await oldImport();
      await queued("before the heal", { resource: s.path, collection: collectionOf(s.calendarID) }, () => edit(s.taskID, { title: "Edited" }));
      await deliverAll(s.taskID);
      await agree(s, new Map(), `second ${name}, healed`);
      assert.match(String((await stored(s.taskID)).recurrence), /RDATE/);
      await change(s.taskID); await deliverAll(s.taskID);
      check(resources.get(s.path)?.data);
      await agree(s, new Map(), `second ${name}`);
    }

    // A repetition set without the calendar's dates: refused with the dates
    // named, the stored state heals, and the person applies or discards it.
    const refusedRule = async () => {
      const s = await oldImport();
      await queued("before the heal", { resource: s.path, collection: collectionOf(s.calendarID) }, () => edit(s.taskID, { recurrence: daily, title: "Edited" }));
      await deliverAll(s.taskID);
      const [row] = (await rows(s.taskID)).filter(item => !done.includes(item.status));
      assert.deepEqual([row?.status, row?.errorCode, row?.payload.unseenDates], ["blocked", "task-unseen-dates", rdate]);
      const shown = (await getTaskDeliveryStatus(owner, s.taskID)).targets[0]!;
      assert.deepEqual([shown.reason, shown.unseenDates, shown.issue, shown.discardDrops, shown.actions], ["unseen-dates", ["2026-10-25T16:00:00Z"], null, ["repetition", "title"], ["apply", "discard"]]);
      assert.match(resources.get(s.path)!.data, /SUMMARY:Water[\s\S]*RDATE:20261025T160000Z/);
      assert.doesNotMatch(resources.get(s.path)!.data, /RRULE/);
      await pull(s);
      assert.equal((await mappingAt(s.taskID, s.calendarID))!.projectionBaseline!.recurrence, rdate, "the stored state heals");
      assert.deepEqual([(await stored(s.taskID)).recurrence, (await stored(s.taskID)).title], [daily, "Edited"], "the waiting change stays the task's");
      return { s, row: row! };
    };
    {
      const { s, row } = await refusedRule();
      await requestTaskDeliveryRetry(owner, s.taskID, row.id); await deliverAll(s.taskID);
      assert.match(resources.get(s.path)!.data, /RRULE:FREQ=DAILY;COUNT=3/); assert.doesNotMatch(resources.get(s.path)!.data, /RDATE/);
      await agree(s, new Map(), "applied");
    }
    {
      const { s } = await refusedRule();
      const before = resources.get(s.path)!.data;
      assert.deepEqual(await discardTaskChangeFromCalendar(await taskOf(s.taskID), (await rows(s.taskID)).find(item => item.status === "blocked")!.id, s.calendarID), []);
      assert.equal(resources.get(s.path)!.data, before, "a discard writes nothing");
      const task = await agree(s, new Map(), "discarded");
      assert.deepEqual([task.title, task.recurrence], ["Water", rdate]);
    }
    {
      // Applied for the dates shown, while the calendar gained another under
      // the same etag: refused again, naming both.
      const { s, row } = await refusedRule();
      const held = resources.get(s.path)!;
      resources.set(s.path, { ...held, data: held.data.replace(rdate, `${rdate},20261026T160000Z`) });
      await requestTaskDeliveryRetry(owner, s.taskID, row.id); await deliverAll(s.taskID);
      assert.deepEqual((await getTaskDeliveryStatus(owner, s.taskID)).targets[0]!.unseenDates, ["2026-10-25T16:00:00Z", "2026-10-26T16:00:00Z"]);
      assert.doesNotMatch(resources.get(s.path)!.data, /RRULE/);
    }
    // A delete never asks about the dates; it conflicts once the calendar
    // changed after the version the person saw: a new title, or dates added
    // to an import not healed yet. The conflict is discarded, which brings
    // the task back as the calendar has it.
    const changedCalendar: Record<string, (data: string) => string> = {
      title: data => data.replace("SUMMARY:Water", "SUMMARY:Calendar"),
      "added dates": data => data.replace(rdate, `${rdate},20261026T160000Z`),
    };
    for (const [name, change] of Object.entries(changedCalendar)) for (const refused of [false, true]) {
      const s = await oldImport(), label = `delete after a calendar change (${name}${refused ? ", rule refused, pulled" : ""})`;
      const paths = { resource: s.path, collection: collectionOf(s.calendarID) };
      if (refused) { await queued("before the heal", paths, () => edit(s.taskID, { recurrence: daily })); await deliverAll(s.taskID); }
      const held = resources.get(s.path)!;
      resources.set(s.path, { etag: `${held.etag.slice(0, -1)}-changed"`, data: change(held.data) });
      if (refused) await pull(s);
      await queued("before the heal", paths, () => remove(s.taskID)); await deliverAll(s.taskID);
      const open = (await rows(s.taskID)).filter(row => !done.includes(row.status));
      assert.deepEqual(open.map(row => `${row.action} ${row.status} ${row.errorCode}`), ["delete conflict task-provider-conflict"], label);
      assert.ok(resources.get(s.path), `${label}: the calendar keeps the task`);
      await discardTaskChangeFromCalendar(await taskOf(s.taskID), open[0]!.id, s.calendarID);
      const task = await agree(s, new Map(), `${label}, discarded`);
      assert.equal(task.title, name === "title" ? "Calendar" : "Water", `${label}: the task is back as the calendar has it`);
    }
    // A switch to all-day before the heal: the dates turn to their day when
    // every zone the due allows agrees; a date with a duration, or a zoned
    // time whose day depends on the zone, is refused with the reason, and
    // the discard brings the task back as the calendar has it.
    const allDayDates: Record<string, string | null> = {
      "RDATE;TZID=Europe/Prague:20261025T170000": "RDATE;VALUE=DATE:20261025",
      "RDATE;TZID=Europe/Prague:20261026T003000": null,
      "RDATE;VALUE=PERIOD:20261025T160000Z/PT1H": null,
    };
    for (const [date, written] of Object.entries(allDayDates)) {
      const s = await oldImport([date]), label = `all-day before the heal (${date})`;
      await queued("before the heal", { resource: s.path, collection: collectionOf(s.calendarID) }, () => edit(s.taskID, { isAllDay: true, due: new Date("2026-10-19T00:00:00.000Z") }));
      await deliverAll(s.taskID);
      const open = (await rows(s.taskID)).filter(row => !done.includes(row.status));
      if (written) {
        assert.deepEqual(open, [], label);
        assert.match(resources.get(s.path)!.data, new RegExp(`DUE;VALUE=DATE:20261019\\r\\n${written}\\r\\n`), label);
        await agree(s, new Map(), label);
        continue;
      }
      assert.deepEqual(open.map(row => `${row.action} ${row.status} ${row.errorCode}`), ["update blocked task-recurrence-projection-unsupported"], label);
      assert.equal((await getTaskDeliveryStatus(owner, s.taskID)).targets[0]!.reason, "recurrence-unsupported", label);
      const before = resources.get(s.path)!.data;
      await discardTaskChangeFromCalendar(await taskOf(s.taskID), open[0]!.id, s.calendarID);
      assert.equal(resources.get(s.path)!.data, before, `${label}: a discard writes nothing`);
      const task = await agree(s, new Map(), `${label}, discarded`);
      assert.deepEqual([task.isAllDay, task.due?.toISOString()], [false, "2026-10-19T16:00:00.000Z"], `${label}: the task is back as the calendar has it`);
    }
    console.log(`CalDAV old imports: ${seen.length * ops.length} cells end written, healed or refused with an exit, then agree after a read and a second change; second changes after a heal, unseen dates applied, discarded and refused again; deletes after a calendar change conflict and are discarded; all-day switches before the heal turn the dates or are refused and discarded: OK`);
  } finally {
    globalThis.fetch = originalFetch;
    await db.delete(taskOutbox).where(eq(taskOutbox.userID, owner));
    await db.delete(user).where(eq(user.id, owner));
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}
main().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
