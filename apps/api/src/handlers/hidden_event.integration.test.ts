import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import express, { type RequestHandler } from "express";
import { eq, inArray } from "drizzle-orm";
import { resolveEventTimeEdit } from "@musubi/calendar";
import { config } from "@musubi/config";
import { CLIENT_VERSION_HEADER, PRODUCT_VERSION } from "@musubi/types";
import {
  account, CALENDAR_SCOPE, calendarEvents, calendarMembers, createCalendar, createEvent, createTask, db, events, getEventSnapshot,
  importExternalCalendar, replaceMemberToken, user,
} from "@musubi/db";
import { issueMemberToken } from "../federation_tokens";
import { requireAuth } from "../middleware/require_auth";
import { middlewareErrorHandler } from "../middleware/error_handler";
import { registerTaskRoutes } from "../task_routes";
import {
  handlerEditEventTime, handlerEventScope, handlerForkEvent, handlerGetAttendees, handlerGetProviderEventState,
  handlerLinkEvent, handlerProviderOrganizer, handlerProviderReminderEdit, handlerProviderRsvpEdit,
  handlerRemoveEvent, handlerSetAttendance, handlerUpdateEvent,
} from "./events";
import {
  handlerDiscardEventAlarm, handlerGetEventDelivery, handlerGetEventDeliveryConflict,
  handlerResolveEventDelivery, handlerRetryEventDelivery,
} from "./event_delivery";
import { handlerLatestOutlookMove, handlerOutlookMoveOptions, handlerPreviewOutlookMove } from "./outlook_moves";
import { handlerDeleteEventReminder, handlerPutEventReminder } from "./reminders";

type Method = "get" | "post" | "put" | "patch" | "delete";
type Call = { method: Method; path: string; body?: unknown };

/** A person who cannot see an event or a task gets the answer of one that does
 * not exist. A person who sees it but may not change it is refused. */
async function main() {
  assert.equal(process.env.ENVIRONMENT, "test");
  const people = { owner: issueMemberToken(), viewer: issueMemberToken(), stranger: issueMemberToken() };
  const id = (name: keyof typeof people) => `hidden-${name}-${run}`;
  const run = randomUUID();
  for (const name of ["owner", "viewer", "stranger"] as const) {
    await db.insert(user).values({ id: id(name), name, email: `${id(name)}@federated.invalid`, isExternal: true });
    await replaceMemberToken(id(name), people[name].tokenHash);
  }
  const shared = await createCalendar({ creatorID: id("owner"), name: "Shared", color: "red" });
  await db.insert(calendarMembers).values({ calendarID: shared.id, userID: id("viewer"), role: "viewer" });
  const own = await createCalendar({ creatorID: id("stranger"), name: "Own", color: "red" });
  const viewerOwn = await createCalendar({ creatorID: id("viewer"), name: "Own", color: "red" });
  // The stranger's own connected calendars, so a request about them goes as far
  // as looking for the event.
  const connected = async (provider: "google" | "microsoft") => {
    const accountId = `${provider}-${run}`;
    await db.insert(account).values({
      id: randomUUID(), userId: id("stranger"), providerId: provider, accountId, scope: CALENDAR_SCOPE[provider],
      accessToken: "test", refreshToken: "test", updatedAt: new Date(),
    });
    return importExternalCalendar(provider, id("stranger"), accountId, provider, { externalId: accountId, name: provider, color: "red" });
  };
  const google = await connected("google");
  const microsoft = await connected("microsoft");
  const time = { kind: "zoned", timeZone: "Europe/Prague", startLocal: "2026-03-28T09:00:00", endLocal: "2026-03-28T10:00:00" } as const;
  const newEvent = (calendars = [shared.id], creator: keyof typeof people = "owner") => createEvent({
    id: randomUUID(), creatorID: id(creator), organizer: id("owner"), title: "Hidden", color: "red",
    recurrence: "RRULE:FREQ=DAILY;COUNT=4", ...resolveEventTimeEdit(time),
  }, calendars);
  const event = await newEvent();
  // An event from before origins were stored is checked through its calendars.
  const legacy = await newEvent();
  await db.update(events).set({ originCalendarID: null }).where(eq(events.id, legacy.id));
  // A deleted event is in no calendar any more.
  const deleted = await newEvent();
  await db.delete(calendarEvents).where(eq(calendarEvents.eventID, deleted.id));
  await db.update(events).set({ deletedAt: new Date() }).where(eq(events.id, deleted.id));
  const task = await createTask({ id: randomUUID(), creatorID: id("owner"), calendarID: shared.id, title: "Hidden" });

  const app = express();
  app.use(express.json());
  const wrap = (handler: RequestHandler): RequestHandler => (req, res, next) => {
    Promise.resolve(handler(req, res, next)).catch(next);
  };
  const on = (method: Method, path: string, handler: RequestHandler) => app[method](`/api/v1${path}`, requireAuth, wrap(handler));
  on("patch", "/events", handlerUpdateEvent);
  on("put", "/events", handlerUpdateEvent);
  on("delete", "/events", handlerRemoveEvent);
  on("put", "/events/:eventId/time", handlerEditEventTime);
  on("post", "/events/:eventId/scope", handlerEventScope);
  on("post", "/events/:eventId/link", handlerLinkEvent);
  on("post", "/events/:eventId/fork", handlerForkEvent);
  on("get", "/events/:eventId/attendees", handlerGetAttendees);
  on("put", "/events/:eventId/attendance", handlerSetAttendance);
  on("get", "/events/:eventId/provider-state", handlerGetProviderEventState);
  on("post", "/events/:eventId/provider-reminders", handlerProviderReminderEdit);
  on("post", "/events/:eventId/provider-rsvp", handlerProviderRsvpEdit);
  on("get", "/events/:eventId/outlook-move/options", handlerOutlookMoveOptions);
  on("get", "/events/:eventId/outlook-move", handlerLatestOutlookMove);
  on("get", "/events/:eventId/delivery", handlerGetEventDelivery);
  on("post", "/events/:eventId/delivery/:operationId/retry", handlerRetryEventDelivery);
  on("get", "/events/:eventId/delivery/:operationId/conflict", handlerGetEventDeliveryConflict);
  on("post", "/events/:eventId/delivery/:operationId/discard-alarm", handlerDiscardEventAlarm);
  on("post", "/events/:eventId/delivery/:operationId/resolve", handlerResolveEventDelivery);
  on("put", "/reminders/events/:eventId", handlerPutEventReminder);
  on("delete", "/reminders/events/:eventId", handlerDeleteEventReminder);
  on("post", "/provider-organizer", handlerProviderOrganizer);
  on("post", "/outlook-moves/preview", handlerPreviewOutlookMove);
  registerTaskRoutes(app);
  app.use(middlewareErrorHandler);
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>(resolve => server.once("listening", resolve));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/v1`;
  const send = async (name: keyof typeof people, { method, path, body }: Call) => {
    const response = await fetch(origin + path, {
      method: method.toUpperCase(),
      headers: { authorization: `Bearer ${people[name].raw}`, "content-type": "application/json", [CLIENT_VERSION_HEADER]: PRODUCT_VERSION },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const { requestId, ...answer } = await response.json() as Record<string, unknown>;
    return { status: response.status, answer };
  };

  const expectedRevision = 1, operationID = randomUUID(), version = "a".repeat(64);
  const edits = (eventID: string, calendarID: string): Call[] => [
    { method: "patch", path: "/events", body: { id: eventID, expectedRevision, patch: { title: "Changed" } } },
    { method: "put", path: "/events", body: { id: eventID, expectedRevision, patch: { title: "Changed" } } },
    { method: "delete", path: "/events", body: { id: eventID, expectedRevision } },
    { method: "delete", path: "/events", body: { id: eventID, expectedRevision, unlinkCalendarID: calendarID } },
    { method: "put", path: `/events/${eventID}/time`, body: { expectedRevision, time } },
    { method: "post", path: `/events/${eventID}/scope`, body: { operationID, expectedRevision, action: "delete", scope: "series" } },
    ...[
      { provider: "google", reminders: { useDefault: true } },
      { provider: "caldav", alarms: { minutesBeforeStart: 5 } },
    ].map((body): Call => ({ method: "post", path: `/events/${eventID}/provider-reminders`, body: { operationID, expectedRevision, expectedStateVersion: version, ...body } })),
    ...[
      { provider: "google", sendUpdates: "all" },
      { provider: "microsoft", notificationPolicy: "send-response" },
      { provider: "caldav", notificationPolicy: "server-reply" },
    ].map((body): Call => ({ method: "post", path: `/events/${eventID}/provider-rsvp`, body: { operationID, expectedRevision, expectedStateVersion: version, response: "accepted", ...body } })),
  ];
  const others = (eventID: string): Call[] => [
    { method: "post", path: `/events/${eventID}/link`, body: { calendarID: own.id, expectedRevision } },
    { method: "post", path: `/events/${eventID}/fork`, body: { calendarID: own.id, expectedRevision } },
    { method: "get", path: `/events/${eventID}/attendees` },
    { method: "put", path: `/events/${eventID}/attendance`, body: { status: "going" } },
    { method: "get", path: `/events/${eventID}/provider-state` },
    { method: "get", path: `/events/${eventID}/outlook-move/options` },
    { method: "get", path: `/events/${eventID}/outlook-move` },
    { method: "get", path: `/events/${eventID}/delivery` },
    { method: "post", path: `/events/${eventID}/delivery/${operationID}/retry` },
    { method: "get", path: `/events/${eventID}/delivery/${operationID}/conflict` },
    { method: "put", path: `/reminders/events/${eventID}`, body: { rule: null } },
    { method: "delete", path: `/reminders/events/${eventID}` },
  ];
  // These answer about a saved delivery or a source calendar of the caller.
  const aboutOwnSource = (eventID: string): Call[] => [
    { method: "post", path: "/provider-organizer", body: { provider: "google", action: "delete", operationID, eventID, calendarID: google.id, expectedRevision, expectedStateVersion: version, sendUpdates: "all" } },
    { method: "post", path: "/outlook-moves/preview", body: { operationID, eventID, calendarID: microsoft.id, expectedVersion: version, eventIDs: [eventID], offsetMinutes: 30 } },
    { method: "post", path: `/events/${eventID}/delivery/${operationID}/discard-alarm`, body: { expectedRevision } },
    { method: "post", path: `/events/${eventID}/delivery/${operationID}/resolve`, body: { kind: "graph-create-adoption", mutationID: operationID, expectedRevision, stateVersion: version } },
    { method: "post", path: `/events/${eventID}/delivery/${operationID}/resolve`, body: { mutationId: operationID, expectedLocalRevision: expectedRevision, expectedLatestOperationId: operationID, expectedRemoteExists: true, expectedRemoteEtag: null } },
  ];
  const tasks = (taskID: string): Call[] => [
    { method: "get", path: `/tasks/${taskID}` },
    { method: "get", path: `/tasks/${taskID}/delivery` },
    { method: "post", path: `/tasks/${taskID}/delivery/${operationID}/retry` },
    { method: "patch", path: `/task-mutations/${taskID}`, body: { expectedRevision, patch: { title: "Changed" } } },
    { method: "put", path: `/task-mutations/${taskID}`, body: { expectedRevision, title: "Changed", calendarID: own.id } },
    { method: "delete", path: `/task-mutations/${taskID}`, body: { expectedRevision } },
    { method: "post", path: `/task-mutations/${taskID}/link`, body: { calendarID: own.id, expectedRevision } },
    { method: "post", path: `/task-mutations/${taskID}/fork`, body: { calendarID: own.id, expectedRevision } },
  ];
  // Database work of one request, counted in statements.
  let statements = 0;
  const counted = new WeakSet<object>();
  db.$client.on("acquire", client => {
    if (counted.has(client)) return;
    counted.add(client);
    const query = client.query;
    client.query = function (this: unknown, ...args: unknown[]) {
      statements++;
      return Reflect.apply(query, this, args);
    } as typeof query;
  });
  const work = async (call: Call) => {
    statements = 0;
    await send("stranger", call);
    return statements;
  };
  const sameWork = async (calls: (target: string) => Call[], hidden: string) => {
    const absent = calls(randomUUID());
    for (const [index, call] of calls(hidden).entries())
      assert.equal(await work(call), await work(absent[index]!), `${call.method} ${call.path}: a hidden event takes the work of an absent one`);
  };
  const sameAnswer = async (calls: (target: string) => Call[], hidden: string, status?: number) => {
    const real = calls(hidden), absent = calls(randomUUID());
    for (const [index, call] of real.entries()) {
      const label = `${call.method} ${call.path} ${JSON.stringify(call.body)}`;
      const answer = await send("stranger", call);
      assert.deepEqual(answer, await send("stranger", absent[index]!), label);
      if (status) assert.equal(answer.status, status, `${label}: ${JSON.stringify(answer)}`);
      else assert.ok(answer.status >= 400 && answer.status < 500, `${label}: ${JSON.stringify(answer)}`);
    }
  };

  const flags = ["eventTimeEditsEnabled", "providerReminderEditsEnabled", "caldavAlarmEditsEnabled", "providerRsvpEditsEnabled", "icloudRsvpEditsEnabled", "providerOrganizerEditsEnabled"] as const;
  const before = flags.map(flag => config.api[flag]);
  try {
    for (const flag of flags) config.api[flag] = true;
    for (const hidden of [event.id, legacy.id, deleted.id]) {
      await sameAnswer(target => edits(target, own.id), hidden, 404);
      await sameAnswer(others, hidden, 404);
      await sameAnswer(aboutOwnSource, hidden);
      await sameWork(target => edits(target, own.id), hidden);
      await sameWork(others, hidden);
    }
    await sameAnswer(tasks, task.id, 404);
    const [organizer, move] = aboutOwnSource(event.id);
    for (const [call, error] of [
      [organizer!, "The source event changed. Refresh before saving."],
      [move!, "The Outlook meeting series changed. Sync and reopen it before making changes."],
    ] as const) assert.deepEqual(await send("stranger", call), { status: 400, answer: { error } });

    for (const seen of [event.id, legacy.id]) {
      for (const call of edits(seen, shared.id)) {
        const refused = await send("viewer", call);
        assert.equal(refused.status, 403, `${call.method} ${call.path}: ${JSON.stringify(refused)}`);
      }
      assert.equal((await getEventSnapshot(seen))!.revision, 1, "nobody changed the event");
    }
    // The home calendar decides, also for the person who created the event: made
    // a viewer there, removed from it, and removed but still seeing the event.
    for (const [creator, calendars, status] of [
      ["viewer", [shared.id], 403], ["stranger", [shared.id], 404], ["stranger", [shared.id, own.id], 403],
    ] as const) {
      const created = await newEvent([...calendars], creator);
      assert.equal((await getEventSnapshot(created.id))!.originCalendarID, shared.id);
      for (const call of edits(created.id, shared.id)) {
        // They may still take it out of their own calendar.
        if (call.method === "delete" && calendars.length > 1) continue;
        const refused = await send(creator, call);
        assert.equal(refused.status, status, `creator, ${call.method} ${call.path}: ${JSON.stringify(refused)}`);
      }
      assert.equal((await getEventSnapshot(created.id))!.revision, 1, "the creator changed nothing");
    }
    assert.equal((await send("viewer", { method: "get", path: `/events/${event.id}/attendees` })).status, 200);
    assert.equal((await send("viewer", { method: "post", path: `/events/${event.id}/fork`, body: { calendarID: viewerOwn.id, expectedRevision } })).status, 201, "who sees an event may still copy it");

    const lateEdit = edits(deleted.id, shared.id)[0]!;
    assert.equal((await send("viewer", lateEdit)).status, 404);
    assert.equal((await send("owner", lateEdit)).status, 409, "an editor learns that the event was deleted");

    // Who sees an event through one calendar acts on all of its calendars: taking
    // it out of their own must leave it in the one they cannot see.
    const both = await newEvent([shared.id, own.id]);
    const unlinked = await send("stranger", { method: "delete", path: "/events", body: { id: both.id, expectedRevision, unlinkCalendarID: own.id } });
    assert.equal(unlinked.status, 200, JSON.stringify(unlinked));
    const left = (await getEventSnapshot(both.id))!;
    assert.deepEqual([left.calendars, left.deletedAt], [[shared.id], null]);

    // A person sends the calendars they see. The others stay, and the answer does not name them.
    const joined = await createCalendar({ creatorID: id("owner"), name: "Joined", color: "red" });
    await db.insert(calendarMembers).values({ calendarID: joined.id, userID: id("stranger"), role: "editor" });
    const plain = (calendars: string[]) => createEvent({
      id: randomUUID(), creatorID: id("owner"), organizer: id("owner"), title: "Plain", color: "red", originCalendarID: calendars[0],
      start: new Date("2026-09-01T09:00:00Z"), end: new Date("2026-09-01T10:00:00Z"),
    }, calendars);
    const [a, b, c] = [joined.id, own.id, shared.id];
    const change = async (name: keyof typeof people, eventID: string, revision: number, patch: object) => {
      const { status, answer } = await send(name, { method: "patch", path: "/events", body: { id: eventID, expectedRevision: revision, patch } });
      const { calendars, revision: savedRevision } = (await getEventSnapshot(eventID))!;
      return { status, answer, revision: savedRevision, saved: [...calendars].sort() };
    };
    for (const [before, sent, patch] of [
      ["A and C", [a, b], {}], ["A, B and C", [a], {}],
      // Old clients send every field, so even a new title carries the calendars.
      ["A, B and C", [a, b], { title: "Renamed" }],
    ] as const) {
      const { id: eventID } = await plain(before === "A and C" ? [a, c] : [a, b, c]);
      const changed = await change("stranger", eventID, 1, { ...patch, calendars: sent });
      assert.equal(changed.status, 200, JSON.stringify(changed.answer));
      assert.deepEqual(changed.saved, [...sent, c].sort(), `${before}: the calendar they cannot see stays`);
      assert.deepEqual([...changed.answer.calendars as string[]].sort(), [...sent].sort());
      assert(!JSON.stringify(changed.answer).includes(c), "the answer names no calendar they cannot see");
      const late = await change("stranger", eventID, 1, { calendars: [a] });
      assert.equal(late.status, 409);
      assert(!JSON.stringify(late.answer).includes(c), "nor does the answer to a late edit");
    }
    const seen = await plain([a, c]);
    assert.deepEqual((await change("owner", seen.id, 1, { calendars: [a] })).saved, [a], "who sees a calendar can still take the event out of it");
    const unchanged = await plain([a, c]);
    assert.equal((await change("stranger", unchanged.id, 1, { calendars: [a] })).revision, 1, "sending what they see changes nothing");

    // The answers stay the same where a server has these edits turned off.
    for (const flag of flags) config.api[flag] = false;
    for (const calls of [(target: string) => edits(target, own.id), others, aboutOwnSource]) await sameAnswer(calls, event.id);
  } finally {
    flags.forEach((flag, index) => { config.api[flag] = before[index]!; });
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await db.delete(user).where(inArray(user.id, [id("owner"), id("viewer"), id("stranger")]));
  }
  console.log("Hidden events and tasks answer as absent ones; a viewer is refused: OK");
}
main().finally(() => db.$client.end());
