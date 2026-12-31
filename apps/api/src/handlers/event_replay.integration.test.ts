import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import express from "express";
import { and, eq, sql } from "drizzle-orm";
import { config } from "@musubi/config";
import {
  calendarMembers, createCalendar, createEvent, db, eventMutations, events, getEventSnapshot,
  patchEventAndCalendarLinks, purgeEventMutations, replaceMemberToken, user,
} from "@musubi/db";
import { CLIENT_VERSION_HEADER, EXPECTED_USER_HEADER, PRODUCT_VERSION, USER_CHECKED_HEADER } from "@musubi/types";
import { issueMemberToken } from "../federation_tokens";
import { middlewareErrorHandler } from "../middleware/error_handler";
import { middlewareLogHandler } from "../middleware/log_handler";
import { requireAuth } from "../middleware/require_auth";
import {
  handlerEditEventTime, handlerForkEvent, handlerLinkEvent, handlerRemoveEvent, handlerUpdateEvent,
} from "./events";

const CRASH = "crash-before-answer";

/** The production handlers behind HTTP. With `crash`, the process kills itself
 * at the moment a successful answer would leave: the change is committed and
 * nobody hears about it. */
async function serve(crash = false) {
  const app = express();
  app.use(middlewareLogHandler);
  app.use(express.json());
  if (crash) app.use((_req, res, next) => {
    const json = res.json.bind(res);
    res.json = (body) => {
      if (res.statusCode < 300) process.kill(process.pid, "SIGKILL");
      return json(body);
    };
    next();
  });
  app.patch("/events", requireAuth, handlerUpdateEvent);
  app.delete("/events", requireAuth, handlerRemoveEvent);
  app.put("/events/:eventId/time", requireAuth, handlerEditEventTime);
  app.post("/events/:eventId/link", requireAuth, handlerLinkEvent);
  app.post("/events/:eventId/fork", requireAuth, handlerForkEvent);
  app.use(middlewareErrorHandler);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { origin: `http://127.0.0.1:${(server.address() as { port: number }).port}`, server };
}

async function person(name: string) {
  const id = `${name}-${randomUUID()}`;
  const token = issueMemberToken();
  await db.insert(user).values({ id, name: id, email: `${id}@federated.invalid`, isExternal: true });
  await replaceMemberToken(id, token.tokenHash);
  return { id, token: token.raw };
}
type Person = Awaited<ReturnType<typeof person>>;

async function main() {
  assert.equal(process.env.ENVIRONMENT, "test", "Requires a disposable test database");
  assert.equal(config.api.eventTimeEditsEnabled, false, "Run with the production flags");
  const { origin, server } = await serve();
  const owner = await person("replay-owner");
  const other = await person("replay-other");
  const calendar = (name: string) => createCalendar({ creatorID: owner.id, name, color: "#112233" });
  const home = await calendar("Home");
  const copy = await calendar("Copy");
  const shared = await calendar("Shared");
  for (const calendarID of [home.id, shared.id])
    await db.insert(calendarMembers).values({ calendarID, userID: other.id, role: "editor" });

  const send = async (
    method: string, path: string, body: unknown,
    { key, as = owner, to = origin, expected }: { key?: string; as?: Person; to?: string; expected?: string } = {},
  ) => {
    const response = await fetch(to + path, {
      method,
      headers: {
        authorization: `Bearer ${as.token}`, "content-type": "application/json",
        [CLIENT_VERSION_HEADER]: PRODUCT_VERSION, ...(key ? { "Idempotency-Key": key } : {}),
        ...(expected === undefined ? {} : { [EXPECTED_USER_HEADER]: expected }),
      },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  const event = (calendars = [home.id], extra = {}) => createEvent({
    id: randomUUID(), creatorID: owner.id, organizer: owner.id, originCalendarID: calendars[0],
    title: "Original", color: "#112233",
    start: new Date("2026-09-01T09:00:00Z"), end: new Date("2026-09-01T10:00:00Z"), ...extra,
  }, calendars);
  const rename = (id: string, title: string, expectedRevision = 1) => ({ id, expectedRevision, patch: { title } });
  const receipts = (key: string) => db.select().from(eventMutations).where(eq(eventMutations.mutationID, key));
  const revision = async (id: string) => (await getEventSnapshot(id))?.revision;

  /** Both requests pass the first receipt lookup before either may write: they
   * meet on the key's own lock, which this holds until both wait for it. */
  async function together(key: string, request: () => ReturnType<typeof send>) {
    let release!: () => void, locked!: () => void;
    const released = new Promise<void>(resolve => { release = resolve; });
    const ready = new Promise<void>(resolve => { locked = resolve; });
    const lock = sql`hashtextextended(${JSON.stringify(["musubi:event-mutation", owner.id, key])}, 0)`;
    const holder = db.transaction(async tx => {
      await tx.execute(sql`select pg_advisory_xact_lock(${lock})`);
      locked();
      await released;
    });
    await ready;
    const answers = Promise.all([request(), request()]);
    const waiting = async () => Number((await db.execute(sql`select count(*) as n from pg_locks
      where locktype = 'advisory' and not granted
        and ((classid::bigint << 32) | objid::bigint) = ${lock}`)).rows[0].n);
    try {
      const deadline = Date.now() + 10_000;
      while (await waiting() < 2) assert(Date.now() < deadline, "both requests must reach the key's lock");
    } finally { release(); await holder; }
    return answers;
  }

  /** Saved, and gone for this person: nothing of the event is told. */
  function assertGone({ status, body }: Awaited<ReturnType<typeof send>>) {
    const { error: _error, requestId: _requestId, ...rest } = body;
    assert.deepEqual([status, rest], [409, { code: "event-mutation-no-longer-active", localCommitted: true }]);
  }

  /** Production runs without explicit time edits. Only a case about them turns
   * them on, and only for itself. */
  async function withTimeEdits(run: () => Promise<void>) {
    config.api.eventTimeEditsEnabled = true;
    try { await run(); } finally { config.api.eventTimeEditsEnabled = false; }
  }

  const cases: Record<string, () => Promise<void>> = {
    async "a move replays with the production flags"() {
      const { id } = await event(), key = randomUUID();
      const moved = { start: "2026-09-02T09:00:00.000Z", end: "2026-09-02T10:00:00.000Z" };
      const first = await send("PATCH", "/events", { id, expectedRevision: 1, patch: moved }, { key });
      assert.deepEqual([first.status, first.body.start, first.body.timeModel ?? null], [200, moved.start, null]);
      assert.deepEqual(await send("PATCH", "/events", { id, expectedRevision: 1, patch: moved }, { key }), first);
      assert.equal(await revision(id), 2);
    },
    async "a change made for another user is refused before anything is written"() {
      const { id } = await event([shared.id]), key = randomUUID();
      const refusal = { error: "You are signed in to another account. No changes were saved.", code: "session-user-changed", localCommitted: false };
      // `other` may edit this event too: only the header stops the change.
      for (const expected of [other.id, "", `${owner.id}, ${other.id}`, owner.id.toUpperCase()]) {
        for (const { status, body: { requestId, ...body } } of [
          await send("PATCH", "/events", rename(id, "Wrong person"), { key, expected }),
          await send("DELETE", "/events", { id, expectedRevision: 1 }, { key, expected }),
        ]) {
          assert.deepEqual({ status, body }, { status: 412, body: refusal });
          assert.equal(typeof requestId, "string");
        }
      }
      assert.equal(await revision(id), 1);
      assert.equal((await receipts(key)).length, 0);
      // The refused key is still free for the person it was made for.
      assert.equal((await send("PATCH", "/events", rename(id, "Right person"), { key, expected: owner.id })).status, 200);
      assert.equal((await send("PATCH", "/events", rename(id, "Right person"), { key, expected: other.id })).status, 412, "a repeat too");
      assert.equal((await send("PATCH", "/events", rename(id, "No header", 2), { as: other })).status, 200);
    },
    async "every signed-in answer says that the user is checked, and to which request"() {
      const { id } = await event();
      const ask = async (headers: Record<string, string>) => {
        const requestID = randomUUID();
        const response = await fetch(`${origin}/events`, {
          method: "PATCH", body: JSON.stringify(rename(id, "Asked", 9)),
          headers: { "content-type": "application/json", "x-request-id": requestID, ...headers },
        });
        await response.arrayBuffer();
        return [response.status, response.headers.get(USER_CHECKED_HEADER) === requestID, response.headers.has(USER_CHECKED_HEADER)];
      };
      const signedIn = { authorization: `Bearer ${owner.token}`, [CLIENT_VERSION_HEADER]: PRODUCT_VERSION };
      assert.deepEqual(await ask(signedIn), [409, true, true]);
      assert.deepEqual(await ask({ ...signedIn, [EXPECTED_USER_HEADER]: other.id }), [412, true, true]);
      assert.deepEqual(await ask({ ...signedIn, [CLIENT_VERSION_HEADER]: "0.1.7" }), [426, true, true]);
      assert.deepEqual(await ask({ [CLIENT_VERSION_HEADER]: PRODUCT_VERSION }), [401, false, false]);
    },
    async "the same edit twice is saved once and answered the same"() {
      const { id } = await event(), key = randomUUID();
      const first = await send("PATCH", "/events", rename(id, "Once"), { key });
      const again = await send("PATCH", "/events", rename(id, "Once"), { key });
      assert.equal(first.status, 200);
      assert.deepEqual(again, first);
      assert.equal(await revision(id), 2);
    },
    async "an edit that changed nothing replays too"() {
      const { id } = await event(), key = randomUUID();
      const first = await send("PATCH", "/events", rename(id, "Original"), { key });
      assert.equal(first.body.revision, 1);
      await send("PATCH", "/events", rename(id, "Later"));
      assert.equal((await send("PATCH", "/events", rename(id, "Original"), { key })).status, 200);
      assert.equal((await getEventSnapshot(id))?.title, "Later");
    },
    async "a key keeps its one meaning"() {
      const { id } = await event(), second = await event(), key = randomUUID();
      await send("PATCH", "/events", rename(id, "Mine"), { key });
      for (const reused of [
        await send("PATCH", "/events", rename(id, "Else"), { key }),
        await send("PATCH", "/events", rename(second.id, "Mine"), { key }),
        await send("DELETE", "/events", { id, expectedRevision: 2 }, { key }),
      ]) {
        assert.equal(reused.status, 409);
        assert.equal(reused.body.code, "event-mutation-duplicate");
        assert.equal(reused.body.localCommitted, false);
      }
      assert.equal((await getEventSnapshot(id))?.title, "Mine");
      assert.equal(await revision(second.id), 1);
      const theirs = await send("PATCH", "/events", rename(id, "Theirs", 2), { key, as: other });
      assert.equal(theirs.body.title, "Theirs", "a key belongs to its actor");
    },
    async "a refused change saves no receipt"() {
      const { id } = await event(), key = randomUUID();
      const stale = await send("PATCH", "/events", rename(id, "Stale", 7), { key });
      assert.equal(stale.status, 409);
      assert.equal(stale.body.code, "event-revision-conflict");
      assert.deepEqual(await receipts(key), []);
      assert.equal((await send("PATCH", "/events", rename(id, "Fresh"), { key })).status, 200);
    },
    async "requests without a key behave as before"() {
      const { id } = await event();
      const before = await db.$count(eventMutations, eq(eventMutations.actorID, owner.id));
      assert.equal((await send("PATCH", "/events", rename(id, "Plain"))).status, 200);
      const repeated = await send("PATCH", "/events", rename(id, "Plain"));
      assert.equal(repeated.status, 409);
      assert.equal(repeated.body.localCommitted, false);
      assert.equal(await db.$count(eventMutations, eq(eventMutations.actorID, owner.id)), before);
    },
    async "a repeat after later edits shows the event as it is now"() {
      const { id } = await event(), key = randomUUID();
      await send("PATCH", "/events", rename(id, "Mine"), { key });
      await send("PATCH", "/events", rename(id, "Newer", 2), { as: other });
      const again = await send("PATCH", "/events", rename(id, "Mine"), { key });
      assert.deepEqual([again.status, again.body.revision, again.body.title], [200, 3, "Newer"]);
      await send("DELETE", "/events", { id, expectedRevision: 3 }, { as: other });
      const gone = await send("PATCH", "/events", rename(id, "Mine"), { key });
      assertGone(gone);
    },
    async "a delete replays although its links are gone"() {
      const { id } = await event([home.id, copy.id]), key = randomUUID(), body = { id, expectedRevision: 1 };
      const first = await send("DELETE", "/events", body, { key });
      assert.deepEqual([first.status, first.body.removed], [200, true]);
      assert.deepEqual(await send("DELETE", "/events", body, { key }), first);
    },
    async "an unlink replays without showing later private content"() {
      const { id } = await event([copy.id, shared.id]), key = randomUUID();
      const body = { id, expectedRevision: 1, unlinkCalendarID: shared.id };
      const first = await send("DELETE", "/events", body, { key, as: other });
      assert.deepEqual([first.status, first.body.removed], [200, false]);
      assert.deepEqual(await send("DELETE", "/events", body, { key, as: other }), first);
      await send("PATCH", "/events", rename(id, "Private", 2));
      const later = await send("DELETE", "/events", body, { key, as: other });
      assert.deepEqual(later, { status: 200, body: { id, revision: 2, calendars: [], removed: false } });
    },
    async "a repeated edit does not name a calendar the person cannot see"() {
      const { id } = await event([home.id, copy.id]), key = randomUUID();
      const body = { id, expectedRevision: 1, patch: { calendars: [home.id, shared.id] } };
      const first = await send("PATCH", "/events", body, { key, as: other });
      assert.deepEqual([first.status, [...first.body.calendars].sort()], [200, [home.id, shared.id].sort()]);
      const again = await send("PATCH", "/events", body, { key, as: other });
      assert.deepEqual([again.status, [...again.body.calendars].sort()], [200, [home.id, shared.id].sort()]);
      assert.equal((await getEventSnapshot(id))!.calendars.length, 3);
    },
    async "a repeat shows nothing to someone who lost access"() {
      const guest = await person("replay-guest");
      const member = { calendarID: home.id, userID: guest.id };
      await db.insert(calendarMembers).values({ ...member, role: "editor" });
      const { id } = await event(), key = randomUUID();
      assert.equal((await send("PATCH", "/events", rename(id, "Guest"), { key, as: guest })).status, 200);
      await db.delete(calendarMembers).where(and(eq(calendarMembers.calendarID, home.id), eq(calendarMembers.userID, guest.id)));
      const again = await send("PATCH", "/events", rename(id, "Guest"), { key, as: guest });
      assertGone(again);
    },
    async "someone else's key tells nothing about the event it changed"() {
      const stranger = await person("replay-stranger");
      const { id } = await event(), key = randomUUID();
      await send("PATCH", "/events", rename(id, "Secret"), { key });
      const said = async (borrowed?: string) => {
        const { status, body: { requestId: _, ...body } } = await send("PATCH", "/events", rename(id, "Secret"), { key: borrowed, as: stranger });
        return { status, body };
      };
      const active = await said(key);
      assert.deepEqual([active.status, active.body.localCommitted], [404, undefined]);
      assert.deepEqual(active, await said());
      await send("DELETE", "/events", { id, expectedRevision: 2 });
      const deleted = await said(key);
      assert.deepEqual([deleted.status, deleted.body.localCommitted], [404, undefined]);
      assert.deepEqual(deleted, await said());
    },
    "time edits, links and copies replay": () => withTimeEdits(async () => {
      const { id } = await event();
      const time = { kind: "zoned", timeZone: "Europe/Prague", startLocal: "2026-09-02T09:00:00", endLocal: "2026-09-02T10:00:00" };
      const twice = async (method: string, path: string, body: unknown) => {
        const key = randomUUID();
        const first = await send(method, path, body, { key });
        assert(first.status < 300, JSON.stringify(first.body));
        const again = await send(method, path, body, { key });
        // An event's calendars are a set: the server names them in no fixed order.
        for (const answer of [first, again]) answer.body.calendars?.sort();
        assert.deepEqual(again, first);
        return first.body;
      };
      const untimed = await event();
      const count = await db.$count(events, eq(events.creatorID, owner.id));
      assert.notEqual((await twice("POST", `/events/${untimed.id}/fork`, { calendarID: copy.id, expectedRevision: 1 })).id, untimed.id);
      assert.equal((await twice("PUT", `/events/${id}/time`, { expectedRevision: 1, time })).revision, 2);
      assert.equal((await twice("PUT", `/events/${id}/time`, { expectedRevision: 2, time })).revision, 2);
      await twice("POST", `/events/${id}/fork`, { calendarID: copy.id, expectedRevision: 2 });
      assert.equal(await db.$count(events, eq(events.creatorID, owner.id)), count + 2, "each copy exists once");
      assert.equal((await twice("POST", `/events/${id}/link`, { calendarID: copy.id, expectedRevision: 2 })).revision, 3);
    }),
    "a time edit that changed nothing replays after someone else's change": () => withTimeEdits(async () => {
      const { id } = await event(), key = randomUUID();
      const time = { kind: "zoned", timeZone: "Europe/Prague", startLocal: "2026-09-02T09:00:00", endLocal: "2026-09-02T10:00:00" };
      assert.equal((await send("PUT", `/events/${id}/time`, { expectedRevision: 1, time })).body.revision, 2);
      const same = { expectedRevision: 2, time };
      assert.equal((await send("PUT", `/events/${id}/time`, same, { key })).body.revision, 2);
      await send("PATCH", "/events", rename(id, "Newer", 2), { as: other });
      const again = await send("PUT", `/events/${id}/time`, same, { key });
      assert.deepEqual([again.status, again.body.revision, again.body.title], [200, 3, "Newer"]);
    }),
    "a key and body meant for one event do not answer for another": () => withTimeEdits(async () => {
      const one = await event(), two = await event();
      const time = { kind: "floating", startLocal: "2026-09-02T09:00:00", endLocal: "2026-09-02T10:00:00" };
      for (const [method, path, body] of [
        ["PUT", "time", { expectedRevision: 1, time }],
        ["POST", "fork", { calendarID: copy.id, expectedRevision: 2 }],
        ["POST", "link", { calendarID: copy.id, expectedRevision: 2 }],
      ] as const) {
        const key = randomUUID(), before = await revision(two.id);
        const first = await send(method, `/events/${one.id}/${path}`, body, { key });
        assert(first.status < 300, JSON.stringify(first.body));
        const count = await db.$count(events, eq(events.creatorID, owner.id));
        const reused = await send(method, `/events/${two.id}/${path}`, body, { key });
        assert.deepEqual([reused.status, reused.body.code], [409, "event-mutation-duplicate"]);
        assert.equal(await revision(two.id), before);
        assert.equal(await db.$count(events, eq(events.creatorID, owner.id)), count);
      }
    }),
    "two identical requests at once save one change": () => withTimeEdits(async () => {
      const { id } = await event();
      const time = { kind: "floating", startLocal: "2026-09-02T09:00:00", endLocal: "2026-09-02T10:00:00" };
      const doomed = await event(), timed = await event();
      for (const [target, method, path, body] of [
        [id, "PATCH", "/events", rename(id, "Together")],
        [timed.id, "PUT", `/events/${timed.id}/time`, { expectedRevision: 1, time }],
        [doomed.id, "DELETE", "/events", { id: doomed.id, expectedRevision: 1 }],
      ] as const) {
        const key = randomUUID();
        const [one, two] = await together(key, () => send(method, path, body, { key }));
        assert.equal(one.status, 200, JSON.stringify(one.body));
        assert.deepEqual(two, one);
        assert.equal(await revision(target), 2);
        assert.equal((await receipts(key)).length, 1);
      }
    }),
    async "a crash after saving and before answering loses nothing"() {
      const { id } = await event(), doomed = await event();
      for (const [target, method, body] of [
        [id, "PATCH", rename(id, "Survived")],
        [doomed.id, "DELETE", { id: doomed.id, expectedRevision: 1 }],
      ] as const) {
        const key = randomUUID();
        const child = fork(fileURLToPath(import.meta.url), [CRASH], { execArgv: process.execArgv });
        const exited = once(child, "exit");
        const [to] = await once(child, "message") as [string];
        await assert.rejects(() => send(method, "/events", body, { key, to }), "the answer is lost");
        assert.equal((await exited)[1], "SIGKILL");
        assert.equal(await revision(target), 2, "the change was saved");
        const again = await send(method, "/events", body, { key });
        assert.equal(again.status, 200, JSON.stringify(again.body));
        assert.equal(again.body.revision, 2);
        assert.equal(await revision(target), 2, "and is not saved again");
      }
    },
    async "a change and its receipt are saved together or not at all"() {
      const { id } = await event(), mutationID = randomUUID();
      await assert.rejects(() => patchEventAndCalendarLinks(id, 1, { title: "Half" }, false, [], {
        actorID: owner.id, mutationID, fingerprint: null as unknown as string,
      }));
      assert.equal(await revision(id), 1);
      assert.deepEqual(await receipts(mutationID), []);
    },
    async "old receipts are purged and recent ones stay"() {
      const { id } = await event(), key = randomUUID(), old = randomUUID();
      await send("PATCH", "/events", rename(id, "Kept"), { key });
      await send("PATCH", "/events", rename(id, "Old", 2), { key: old });
      await db.update(eventMutations).set({ createdAt: new Date("2020-01-01") }).where(eq(eventMutations.mutationID, old));
      await purgeEventMutations(new Date("2020-01-02"));
      assert.equal((await receipts(key)).length, 1);
      assert.equal((await receipts(old)).length, 0);
    },
  };
  try {
    for (const [name, run] of Object.entries(cases)) {
      await run();
      console.log(`Event replay: ${name}: PASS`);
    }
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

async function crashingServer() {
  process.send!((await serve(true)).origin);
}

(process.argv[2] === CRASH ? crashingServer() : main().then(() => process.exit(0)))
  .catch(error => { console.error(error); process.exit(1); });
