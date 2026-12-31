import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import express from "express";
import { and, eq, inArray } from "drizzle-orm";
import {
  createCalendar,
  db,
  getEvent,
  events,
  getEventCalendars,
  replaceMemberToken,
  user,
  removeCalendar,
  linkEventToCalendars,
  importExternalCalendar,
  removeExternalAccountData,
  upsertExternalEvent,
  eventOutbox,
  externalEvents,
  purgeDeletedEvents,
} from "@musubi/db";
import {
  CLIENT_VERSION_HEADER,
  PRODUCT_VERSION,
  EventSchema,
} from "@musubi/types";
import { issueMemberToken } from "../federation_tokens";
import { requireAuth } from "../middleware/require_auth";
import { middlewareErrorHandler } from "../middleware/error_handler";
import {
  handlerCreateEvent,
  handlerGetEvents,
  handlerUpdateEvent,
  handlerRemoveEvent,
  handlerLinkEvent,
  handlerForkEvent,
} from "./events";
import { handlerStream } from "./stream";

type Send = (method: string, body?: unknown, path?: string) => Promise<{ status: number; body: any }>;

/** An event may leave its other calendars, but its home only together with all of them. */
async function checkHomeKept(userID: string, send: Send) {
  const calendar = async (name: string) => (await createCalendar({ creatorID: userID, name, color: "#112233" })).id;
  const [home, copy] = [await calendar("Owns it"), await calendar("Shows it")];
  const add = async (calendars: string[]) => {
    const created = await send("POST", {
      id: randomUUID(), creatorID: userID, organizer: userID, title: "Shared", color: "#112233", calendars, originCalendarID: home,
      start: "2026-09-01T09:00:00Z", end: "2026-09-01T10:00:00Z", isAllDay: false, isCanceled: false, hasAttendees: false,
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    return created.body.id as string;
  };
  const id = await add([home, copy]);
  for (const [method, body] of [
    ["DELETE", { id, expectedRevision: 1, unlinkCalendarID: home }],
    ["DELETE", { id, expectedRevision: 1, unlinkCalendarID: home.toUpperCase() }],
    ["PATCH", { id, expectedRevision: 1, patch: { title: "Homeless", calendars: [copy] } }],
  ] as const) {
    const refused = await send(method, body);
    assert.equal(refused.status, 403, `${method}: ${JSON.stringify(refused.body)}`);
    assert.match(refused.body.error, /leave its home calendar/);
    assert.deepEqual((await getEventCalendars(id)).sort(), [home, copy].sort());
    assert.equal((await getEvent(id)).revision, 1);
  }
  const unlinked = await send("DELETE", { id, expectedRevision: 1, unlinkCalendarID: copy });
  assert.deepEqual([unlinked.status, unlinked.body.removed, unlinked.body.calendars], [200, false, [home]]);
  const last = await send("DELETE", { id, expectedRevision: 2, unlinkCalendarID: home });
  assert.deepEqual([last.status, last.body.removed], [200, true], "out of its only calendar is deleted");
  const whole = await send("DELETE", { id: await add([home, copy]), expectedRevision: 1 });
  assert.deepEqual([whole.status, whole.body.removed], [200, true]);
}

/** Occurrences with another home stay when their imported series leaves with its
 * account. Each is then unlinked and deleted like a single event. */
async function checkLeftBehindOccurrences(userID: string, send: Send, openStream: () => Promise<() => Promise<any>>) {
  const ownCalendar = async (name: string) => (await createCalendar({ creatorID: userID, name, color: "#112233" })).id;
  const [home, copy] = [await ownCalendar("Kept"), await ownCalendar("Second")];
  const provider = "google", remote = "series-calendar";
  const connect = (accountID: string, externalId = remote) =>
    importExternalCalendar(provider, userID, accountID, accountID, { externalId, name: accountID, color: "#112233" });
  const pull = async (calendarID: string, externalID: string, originalDay?: number) => {
    const local = (hour: number) => `2030-01-0${originalDay ?? 1}T${hour}:00:00.000`;
    const [startLocal, endLocal] = originalDay ? [local(14), local(15)] : [local(10), local(11)];
    await upsertExternalEvent(provider, userID, calendarID, remote, externalID, {
      title: externalID, color: "#112233", start: new Date(`${startLocal}Z`), end: new Date(`${endLocal}Z`),
      isAllDay: false, organizer: userID, description: null, location: null, url: null, recurrence: originalDay ? null : "FREQ=DAILY;COUNT=9",
    }, `"${externalID}"`, "series@example.test", undefined, {
      timeModel: { kind: "zoned", timeZone: "UTC", startLocal, endLocal },
      ...(originalDay ? { externalSeriesID: "series", originalStart: { kind: "instant", value: `${local(10)}Z` } } : {}),
    });
    const [mapping] = await db.select().from(externalEvents)
      .where(and(eq(externalEvents.calendarID, calendarID), eq(externalEvents.externalEventID, externalID)));
    assert.ok(mapping, `${externalID} was not imported`);
    return mapping.eventID;
  };
  const pullFamily = async (calendarID: string) =>
    [await pull(calendarID, "series"), await pull(calendarID, "second", 2), await pull(calendarID, "third", 3)] as const;
  const listed = async () => (await send("GET")).body.events.map((event: { id: string }) => event.id) as string[];
  const remove = async (id: string, unlinkCalendarID?: string) =>
    send("DELETE", { id, expectedRevision: (await getEvent(id)).revision, ...(unlinkCalendarID ? { unlinkCalendarID } : {}) });
  const link = async (id: string, calendarID: string) =>
    assert.equal((await send("POST", { calendarID, expectedRevision: (await getEvent(id)).revision }, `/events/${id}/link`)).status, 200);

  const mirror = await connect("series-account");
  const [series, second, third] = await pullFamily(mirror.id);
  for (const calendarID of [home, copy]) await link(second, calendarID);
  await link(third, home);
  // Only an occurrence with another home outlives the calendar of its series.
  await db.update(events).set({ originCalendarID: home }).where(inArray(events.id, [second, third]));

  // The series still lives in its calendar: its occurrence keeps the family path.
  const live = await getEvent(second);
  const refused = await remove(second, home);
  assert.equal(refused.status, 400);
  assert.match(refused.body.error, /occurrence-aware/);
  assert.deepEqual(await getEvent(second), live);

  await removeExternalAccountData(provider, userID, "series-account");
  assert.ok((await getEvent(series)).deletedAt);
  assert.ok((await listed()).includes(second));

  const unlinked = await remove(second, copy);
  assert.equal(unlinked.status, 200, JSON.stringify(unlinked.body));
  assert.equal(unlinked.body.removed, false);
  assert.deepEqual(await getEventCalendars(second), [home]);
  const nextRemoval = await openStream();
  const deleted = await remove(second);
  assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
  assert.equal(deleted.body.removed, true);
  assert.equal((await nextRemoval()).id, second, "other clients are told to drop it");
  assert.ok((await getEvent(second)).deletedAt);
  assert.deepEqual((await listed()).filter((id) => [series, second, third].includes(id)), [third]);

  // Reconnecting imports the series anew and leaves what was deleted alone.
  const tombstone = await getEvent(second);
  const again = await connect("series-account");
  const imported = await pullFamily(again.id);
  assert.ok(![series, second, third].some((id) => imported.includes(id)));
  assert.deepEqual(await getEvent(second), tombstone);
  assert.ok(!(await listed()).includes(second));

  // A copy in another provider calendar still needs a time-aware provider write.
  const sibling = await connect("sibling-account", "sibling-calendar");
  await linkEventToCalendars(third, [sibling.id]);
  const held = await getEvent(third);
  const unsupported = await remove(third);
  assert.match(unsupported.body.error, /time-model-aware provider write/);
  assert.deepEqual(await getEvent(third), held);
  assert.deepEqual((await getEventCalendars(third)).sort(), [home, sibling.id].sort());
  await removeExternalAccountData(provider, userID, "sibling-account");
  assert.equal((await remove(third)).status, 200);

  assert.deepEqual(await db.select().from(eventOutbox).where(inArray(eventOutbox.eventID, [series, second, third])), []);
  await db.update(events).set({ deletedAt: new Date("2020-01-01") }).where(inArray(events.id, [series, second, third]));
  await purgeDeletedEvents(new Date("2021-01-01"));
  assert.deepEqual(await db.select().from(events).where(inArray(events.id, [series, second, third])), []);
}

async function main() {
  assert.equal(process.env.ENVIRONMENT, "test");
  const id = `event-cas-${randomUUID()}`;
  const token = issueMemberToken();
  await db
    .insert(user)
    .values({ id, name: id, email: `${id}@federated.invalid`, isExternal: true });
  await replaceMemberToken(id, token.tokenHash);
  const home = await createCalendar({
    creatorID: id,
    name: "Home",
    color: "#112233",
  });
  const copy = await createCalendar({
    creatorID: id,
    name: "Copy",
    color: "#112233",
  });
  const forkHome = await createCalendar({
    creatorID: id,
    name: "Fork",
    color: "#112233",
  });
  const app = express();
  app.use(express.json());
  app.get("/events", requireAuth, handlerGetEvents);
  app.get("/stream", requireAuth, handlerStream);
  app.post("/events", requireAuth, handlerCreateEvent);
  app.patch("/events", requireAuth, handlerUpdateEvent);
  app.put("/events", requireAuth, handlerUpdateEvent);
  app.delete("/events", requireAuth, handlerRemoveEvent);
  app.post("/events/:eventId/link", requireAuth, handlerLinkEvent);
  app.post("/events/:eventId/fork", requireAuth, handlerForkEvent);
  app.use(middlewareErrorHandler);
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const send = async (
    method: string,
    body?: unknown,
    path = "/events",
    version = PRODUCT_VERSION,
  ) => {
    const response = await fetch(origin + path, {
      method,
      headers: {
        authorization: `Bearer ${token.raw}`,
        [CLIENT_VERSION_HEADER]: version,
        "content-type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  /** Connects a client; the returned call resolves with the next event_removed message it receives. */
  const openStream = async () => {
    const response = await fetch(`${origin}/stream`, { headers: { authorization: `Bearer ${token.raw}`, [CLIENT_VERSION_HEADER]: PRODUCT_VERSION } });
    assert.equal(response.status, 200);
    return async () => {
      let text = "";
      for await (const chunk of response.body!.pipeThrough(new TextDecoderStream())) {
        text += chunk;
        for (const line of text.split("\n\n").slice(0, -1)) {
          const message = line.startsWith("data: {") ? JSON.parse(line.slice(6)) : null;
          if (message?.type === "event_removed") return message.payload;
        }
      }
      throw new Error("The stream ended without a removal");
    };
  };
  try {
    const input = {
      id: randomUUID(),
      creatorID: id,
      organizer: id,
      title: "Original",
      color: "#112233",
      calendars: [home.id],
      originCalendarID: home.id,
      start: "2026-09-01T23:00:00Z",
      end: "2026-09-03T02:00:00Z",
      isAllDay: false,
      isCanceled: false,
      description: "Preserve",
      location: "Room",
      hasAttendees: true,
    };
    const created = await send("POST", input);
    assert.equal(created.status, 201);
    assert.equal(created.body.revision, 1);
    const eventID = created.body.id;
    assert.equal(
      EventSchema.parse((await send("GET")).body.events[0]).revision,
      1,
      "read validator preserves authoritative revision",
    );
    for (const expectedRevision of [undefined, null, 0, -1, 1.5, "1"]) {
      assert.equal(
        (
          await send("PATCH", {
            id: eventID,
            expectedRevision,
            patch: { title: "Invalid" },
          })
        ).status,
        400,
      );
      assert.equal(
        (await send("DELETE", { id: eventID, expectedRevision })).status,
        400,
      );
      assert.equal(
        (
          await send(
            "POST",
            { calendarID: copy.id, expectedRevision },
            `/events/${eventID}/link`,
          )
        ).status,
        400,
      );
    }
    assert.equal(
      (await send("PUT", { ...created.body, title: "Legacy bypass" })).status,
      400,
    );
    assert.equal(
      (
        await send("PATCH", {
          id: eventID,
          expectedRevision: 1,
          patch: { scopeEditValidated: true },
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await send(
          "PATCH",
          { id: eventID, expectedRevision: 1, patch: { title: "Old" } },
          "/events",
          "0.1.7",
        )
      ).status,
      426,
    );
    const first = await send("PATCH", {
      id: eventID,
      expectedRevision: 1,
      patch: { start: "2026-09-02T00:00:00Z" },
    });
    assert.equal(first.status, 200);
    assert.equal(first.body.revision, 2);
    assert.equal(
      first.body.hasAttendees,
      true,
      "omitted read-default field preserved",
    );
    const stale = await send("PATCH", {
      id: eventID,
      expectedRevision: 1,
      patch: { title: "Second real draft" },
    });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.localCommitted, false);
    assert.equal(stale.body.currentRevision, 2);
    assert.equal((await getEvent(eventID)).title, "Original");
    assert.equal(
      (await getEvent(eventID)).start.toISOString(),
      first.body.start,
    );
    const before = await getEvent(eventID);
    const noop = await send("PATCH", {
      id: eventID,
      expectedRevision: 2,
      patch: { title: "Original" },
    });
    assert.equal(noop.body.revision, 2);
    assert.equal(
      (await getEvent(eventID)).updatedAt.getTime(),
      before.updatedAt.getTime(),
    );
    const cleared = await send("PATCH", {
      id: eventID,
      expectedRevision: 2,
      patch: { description: null },
    });
    assert.equal(cleared.body.description, null);
    assert.equal(cleared.body.location, "Room");
    const racers = await Promise.all([
      send("PATCH", {
        id: eventID,
        expectedRevision: 3,
        patch: { title: "Race A", calendars: [home.id, copy.id] },
      }),
      send("PATCH", {
        id: eventID,
        expectedRevision: 3,
        patch: { title: "Race B", calendars: [home.id, copy.id] },
      }),
    ]);
    assert.deepEqual(racers.map((r) => r.status).sort(), [200, 409]);
    assert.equal((await getEvent(eventID)).revision, 4);
    assert.deepEqual(
      (await getEventCalendars(eventID)).sort(),
      [home.id, copy.id].sort(),
    );
    assert.equal(
      (
        await send(
          "POST",
          { calendarID: forkHome.id, expectedRevision: 3 },
          `/events/${eventID}/fork`,
        )
      ).status,
      409,
    );
    const fork = await send(
      "POST",
      { calendarID: forkHome.id, expectedRevision: 4 },
      `/events/${eventID}/fork`,
    );
    assert.equal(fork.status, 201);
    assert.equal(fork.body.revision, 1);
    assert.notEqual(fork.body.id, eventID);
    assert.equal((await getEvent(eventID)).revision, 4);
    await linkEventToCalendars(eventID, [copy.id]);
    assert.equal(
      (await getEvent(eventID)).revision,
      4,
      "administrative no-op links do not bump",
    );
    await removeCalendar(copy.id);
    assert.equal(
      (await getEvent(eventID)).revision,
      5,
      "FK link cascade changes surviving identity revision",
    );
    const deleted = await send("DELETE", { id: eventID, expectedRevision: 5 });
    assert.equal(deleted.status, 200);
    assert.equal(deleted.body.revision, 6);
    assert.equal(deleted.body.removed, true);
    assert.equal(
      (await send("PATCH", { id: eventID, expectedRevision: 6, patch: {} }))
        .status,
      409,
    );
    // Fault the actual pool query only AFTER the real transaction is visible.
    // Preflight/auth stay live; no handler or writer is replaced.
    const pool = db.$client;
    const query = pool.query.bind(pool);
    for (const operation of ["create", "update", "delete", "unlink", "link", "fork"] as const) {
      for (const reconciliation of ["read-failure", "purge"] as const) {
        const source = { ...input, id: randomUUID(), calendars: [home.id] };
        if (operation !== "create") assert.equal((await send("POST", source)).status, 201);
        let notificationFailed = false;
        let committedID = source.id;
        (pool as any).query = async (config: any, ...args: any[]) => {
          const text = typeof config === "string" ? config : config.text;
          if (text.includes('from "calendar_members"')) {
            const rows = await query('select id, revision from events where creator_id = $1 and id = $2', [id, source.id]);
            const forks = operation === "fork" ? await query('select id from events where origin_calendar_id = $1', [forkHome.id]) : undefined;
            // Fork destination contains the earlier regression's fork too; identify the new one below.
            const freshFork = forks?.rows.find((row) => !knownForks.has(row.id));
            if ((operation === "create" && rows.rows.length) ||
                (["update", "delete", "unlink", "link"].includes(operation) && rows.rows[0]?.revision === 2) || freshFork) {
              notificationFailed = true;
              if (freshFork) committedID = freshFork.id;
              if (reconciliation === "purge") await query('delete from events where id = $1', [committedID]);
              throw new Error("injected postcommit member lookup failure");
            }
          }
          if (notificationFailed && reconciliation === "read-failure" && text.includes('from "events"'))
            throw new Error("injected reconciliation read failure");
          return (query as any)(config, ...args);
        };
        const knownForks = new Set((await query('select id from events where origin_calendar_id = $1', [forkHome.id])).rows.map((row) => row.id));
        let response;
        try {
          response = operation === "create" ? await send("POST", source)
            : operation === "update" ? await send("PATCH", { id: source.id, expectedRevision: 1, patch: { title: "Committed" } })
            : operation === "delete" || operation === "unlink" ? await send("DELETE", { id: source.id, expectedRevision: 1, ...(operation === "unlink" ? { unlinkCalendarID: home.id } : {}) })
            : await send("POST", { calendarID: forkHome.id, expectedRevision: 1 }, `/events/${source.id}/${operation}`);
        } finally { pool.query = query; }
        assert.equal(notificationFailed, true, `${operation} crossed notification boundary`);
        assert.equal(response.status, 502);
        assert.equal(response.body.localCommitted, true);
        assert.equal(response.body.current, undefined, "last committed receipt is not fabricated latest state");
        assert.equal(response.body.committed[0].id, committedID);
        assert.equal(response.body.committed[0].revision, ["create", "fork"].includes(operation) ? 1 : 2);
        assert.deepEqual(response.body.delivery, { completed: false, status: "unconfirmed" });
      }
    }
    // Metadata remains read/write-gated, but legacy PATCH must already fail
    // safely if storage contains a known model (for example after rehydration).
    const knownTime = { ...input, id: randomUUID(), hasAttendees: false };
    assert.equal((await send("POST", knownTime)).status, 201);
    await db.update(events).set({ timeModel: {
      kind: "zoned", timeZone: "UTC",
      startLocal: "2026-09-01T23:00:00.000", endLocal: "2026-09-03T02:00:00.000",
    } }).where(eq(events.id, knownTime.id));
    const beforeKnown = await getEvent(knownTime.id);
    const rejectedTime = await send("PATCH", { id: knownTime.id, expectedRevision: 1,
      patch: { start: "2026-09-02T23:00:00Z", title: "must not save", calendars: [forkHome.id] },
    });
    assert.equal(rejectedTime.status, 400);
    assert.match(rejectedTime.body.error, /time-model-aware/);
    assert.deepEqual(await getEvent(knownTime.id), beforeKnown);
    assert.deepEqual(await getEventCalendars(knownTime.id), [home.id]);
    assert.equal((await send("PATCH", { id: knownTime.id, expectedRevision: 1,
      patch: { title: "Safe title" },
    })).status, 200);
    assert.deepEqual((await getEvent(knownTime.id)).timeModel, beforeKnown.timeModel);

    await checkHomeKept(id, send);
    await checkLeftBehindOccurrences(id, send, openStream);

    // Ordinary reminder cleanup failure is intentionally best-effort already.
    const cleanupEvent = { ...input, id: randomUUID() };
    assert.equal((await send("POST", cleanupEvent)).status, 201);
    let cleanupFailed = false;
    (pool as any).query = async (config: any, ...args: any[]) => {
      const text = typeof config === "string" ? config : config.text;
      if (text.startsWith('delete from "pending_notifications"')) {
        cleanupFailed = true;
        throw new Error("injected deletion cleanup failure");
      }
      return (query as any)(config, ...args);
    };
    try {
      const response = await send("DELETE", { id: cleanupEvent.id, expectedRevision: 1 });
      assert.equal(response.status, 200);
      assert.equal(response.body.event.revision, 2);
      assert.equal(response.body.removed, true);
      assert.equal(cleanupFailed, true);
    } finally { pool.query = query; }
    console.log(
      "authenticated Event PATCH/CAS: read, null, no-op, race, links, fork, cascade, tombstone, old-client and legacy refusal OK",
    );
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await db.delete(user).where(eq(user.id, id));
  }
}
main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
