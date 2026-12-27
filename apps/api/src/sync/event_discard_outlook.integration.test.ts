import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { config } from "@musubi/config";
import { resolveEventTimeEdit } from "@musubi/calendar";
import {
  account, applyLocalEventScope, CALENDAR_SCOPE, createEvent, db, eventOutbox, events, getEvent, getEventDeliveryStatus, importExternalCalendar, importExternalEvent,
  patchEventAndCalendarLinks, readGraphFamilyContext, replaceGraphFamily, upsertExternalEvent, user,
} from "@musubi/db";
import { EventSchema, type EventDiscardEffect } from "@musubi/types";
import { microsoftAdapter } from "./adapters/microsoft";
import { graphFamilyObservation } from "./adapters/microsoft_series_delete";
import { graphSeriesFamilyEvidence } from "./adapters/microsoft_series_family";
import { prepareEventWrites } from "./engine";
import { deliverEventOutbox } from "./event_delivery";
import { discardUnsentEventChange } from "./event_discard";

type Item = Record<string, any>;
const day = (value: number, hour: string) => ({ dateTime: `2026-09-${value}T${hour}:00:00`, timeZone: "UTC" });
const plain = (): Item => ({
  id: "single", iCalUId: "single-uid", "@odata.etag": 'W/"1"', type: "singleInstance", subject: "Before", body: { contentType: "text", content: "Notes" }, location: { displayName: "Office" },
  organizer: { emailAddress: { address: "owner@example.test" } }, isOrganizer: true, isCancelled: false, isDraft: false, isOnlineMeeting: false, onlineMeeting: null, onlineMeetingUrl: null, attendees: [],
  isAllDay: false, originalStartTimeZone: "UTC", originalEndTimeZone: "UTC", start: day(25, "09"), end: day(25, "10"), recurrence: null, isReminderOn: true, reminderMinutesBeforeStart: 15,
  showAs: "busy", sensitivity: "normal", responseStatus: { response: "organizer" },
});

async function main() {
  assert.equal(process.env.ENVIRONMENT, "test", "Use a disposable test database");
  const realFetch = globalThis.fetch, enabled = config.api.eventTimeEditsEnabled, owners: string[] = [];
  let items: Item[] = [], writes = 0;
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input)); assert.equal(url.origin, "https://graph.microsoft.com");
    if (url.pathname === "/v1.0/me") return json({ id: "graph-user", mail: "owner@example.test", userPrincipalName: "owner@example.test" });
    if (url.pathname === "/v1.0/me/calendars/native") return json({ id: "native", canEdit: true, canViewPrivateItems: true, owner: { address: "owner@example.test" } });
    if (init?.method && init.method !== "GET") { writes++; return json({}, 412); }
    if (url.pathname.endsWith("/instances")) return json({ value: items.filter(item => item.seriesMasterId) });
    const item = items.find(value => value.id === url.pathname.split("/").pop());
    return item ? json(item) : json({ error: { code: "ErrorItemNotFound" } }, 404);
  };
  config.api.eventTimeEditsEnabled = true;

  async function setup() {
    const owner = `discard-outlook-${randomUUID()}`; owners.push(owner); writes = 0;
    await db.insert(user).values({ id: owner, name: "Owner", email: `${owner}@example.test` });
    await db.insert(account).values({ id: randomUUID(), userId: owner, providerId: "microsoft", accountId: owner, scope: CALENDAR_SCOPE.microsoft, refreshToken: "fixture", accessToken: "fixture", accessTokenExpiresAt: new Date(Date.now() + 3_600_000) });
    const calendar = await importExternalCalendar("microsoft", owner, owner, "Fixture", { externalId: "native", name: "Fixture", color: "#123456" });
    const shown = async () => (await db.select().from(events).where(and(eq(events.creatorID, owner), isNull(events.deletedAt)))).filter(event => !event.isCanceled).map(event => event.title).sort();
    /** Delivers the change into a newer version, discards it, and proves nothing was written by that. */
    const discard = async (operationID: string, effect: EventDiscardEffect) => {
      await deliverEventOutbox(operationID, () => microsoftAdapter);
      const [row] = await db.select().from(eventOutbox).where(eq(eventOutbox.id, operationID)); assert.equal(row!.status, "conflict", row!.errorCode ?? "");
      const target = (await getEventDeliveryStatus(owner, row!.eventID)).targets.find(item => item.operationId === operationID)!, sent = writes;
      assert.equal(target.discard?.effect, effect);
      const run = () => discardUnsentEventChange(owner, row!.eventID, operationID, target.discard!.revision, () => microsoftAdapter);
      assert.ok(await run()); assert.equal(await run(), null, "a repeated request has nothing to do"); assert.equal(writes, sent);
    };
    return { owner, calendar, shown, discard };
  }

  try {
    // One event whose edit met a newer version.
    {
      const f = await setup(), native = plain(); items = [native];
      const event = EventSchema.parse({ id: randomUUID(), creatorID: f.owner, organizer: "", title: "Before", description: "Notes", location: "Office", start: "2026-09-25T09:00:00Z", end: "2026-09-25T10:00:00Z", isAllDay: false, isCanceled: false, color: "#123456", originCalendarID: f.calendar.id, calendars: [f.calendar.id] });
      await createEvent(event, event.calendars); await importExternalEvent("microsoft", event.id, f.calendar.id, "native", native.id, native["@odata.etag"]);
      const previous = { ...(await getEvent(event.id)), calendars: [f.calendar.id] }, patch = { title: "Mine" };
      const { outbox } = await prepareEventWrites([{ action: "update", calendarIDs: [f.calendar.id], event: { ...previous, ...patch }, previous, patch }], { actorID: f.owner, mutationID: randomUUID() });
      await patchEventAndCalendarLinks(event.id, previous.revision!, patch, false, outbox); assert.deepEqual(await f.shown(), ["Mine"]);
      Object.assign(native, { subject: "Theirs", "@odata.etag": 'W/"2"' });
      await f.discard(outbox[0]!.id!, "revert"); assert.deepEqual(await f.shown(), ["Theirs"]);
    }
    // A deleted series and one deleted occurrence come back with the complete series Outlook holds.
    for (const scope of ["series", "occurrence"] as const) {
      const f = await setup();
      const master: Item = { ...plain(), id: "master", iCalUId: "master-uid", type: "seriesMaster", cancelledOccurrences: [], exceptionOccurrences: [],
        recurrence: { pattern: { type: "daily", interval: 1 }, range: { type: "numbered", numberOfOccurrences: 3, startDate: "2026-09-25", recurrenceTimeZone: "UTC" } } };
      const instances = [25, 26, 27].map((value): Item => ({ ...plain(), id: `occ-${value}`, iCalUId: `uid-${value}`, "@odata.etag": `W/"occ-${value}"`, type: "occurrence", seriesMasterId: "master", originalStart: `2026-09-${value}T09:00:00Z`, start: day(value, "09"), end: day(value, "10") }));
      items = [master, ...instances];
      const time = resolveEventTimeEdit({ kind: "zoned", timeZone: "UTC", startLocal: "2026-09-25T09:00:00", endLocal: "2026-09-25T10:00:00" });
      const template = EventSchema.parse({ id: randomUUID(), creatorID: f.owner, title: "Before", organizer: "owner@example.test", color: "#123456", recurrence: "RRULE:FREQ=DAILY;COUNT=3", isCanceled: false, calendars: [f.calendar.id], ...time });
      const observation = graphFamilyObservation(graphSeriesFamilyEvidence(master, instances, template, { externalEventId: "master", icalUid: "master-uid" }));
      await upsertExternalEvent("microsoft", f.owner, f.calendar.id, "native", "master", { ...observation.master.values, color: "#123456" }, master["@odata.etag"], "master-uid", undefined, { timeModel: time.timeModel }, undefined, observation.master.providerState);
      const address = { userID: f.owner, accountID: f.owner, calendarID: f.calendar.id, externalMasterID: "master" };
      await replaceGraphFamily(await readGraphFamilyContext(address), observation); const before = await f.shown();
      const context = await readGraphFamilyContext(address), child = context.children.find(value => value.originalStart?.value.includes("2026-09-26"))!;
      const request = { action: "delete", operationID: randomUUID(), expectedRevision: context.root.revision, ...(scope === "series" ? { scope } : { scope, originalStart: child.originalStart, expectedOccurrenceRevision: child.revision }) };
      const saved = await applyLocalEventScope(context.root.id, f.owner, request, { graphDeletion: await microsoftAdapter.prepareGraphDeletion!(context, request) });
      assert.equal(saved.status, "saved"); assert.notDeepEqual(await f.shown(), before);
      for (const item of items) Object.assign(item, { subject: "Theirs", "@odata.etag": `W/"${item.id}-2"` });
      await f.discard(request.operationID, "restore"); assert.deepEqual(await f.shown(), before.map(() => "Theirs"));
      await readGraphFamilyContext(address);
    }
  } finally {
    globalThis.fetch = realFetch; config.api.eventTimeEditsEnabled = enabled;
    for (const owner of owners) await db.delete(user).where(eq(user.id, owner));
    await db.$client.end();
  }
  console.log("Discarding an unsent Outlook event change: OK");
}

main().catch(error => { console.error(error); process.exitCode = 1; });
