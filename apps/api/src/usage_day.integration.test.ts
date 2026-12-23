// Definitions of the usage statistics on a small made-up database, and what
// reaches a Rustrak: one sample per number and day, with nothing private.
// Everything happens in March 2001, where no other suite has rows.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { gunzipSync } from "node:zlib";

type Item = { name: string; type: string; value: number; attributes: Record<string, { value: unknown }> };
const received: Item[] = [];
const rustrak = createServer((request, response) => {
  const chunks: Buffer[] = [];
  request.on("data", chunk => chunks.push(chunk));
  request.on("end", () => {
    const raw = Buffer.concat(chunks);
    const lines = (request.headers["content-encoding"] === "gzip" ? gunzipSync(raw) : raw).toString().split("\n").filter(Boolean).map(line => JSON.parse(line));
    lines.forEach((line, index) => { if (line.type === "trace_metric") received.push(...lines[index + 1].items); });
    response.end("{}");
  });
});

async function main() {
  assert.equal(process.env.ENVIRONMENT, "test", "Run only against a test database");
  await new Promise<void>(resolve => rustrak.listen(0, "127.0.0.1", resolve));
  process.env.SENTRY_DSN = `http://public@127.0.0.1:${(rustrak.address() as AddressInfo).port}/1`;
  await import("./instrument");
  const Sentry = await import("@sentry/node");
  const { and, eq, inArray, isNotNull } = await import("drizzle-orm");
  const t = await import("@musubi/db");
  const { db } = t;
  const { recordSyncRun, metricsRegistry } = await import("./metrics");
  const { countUsageDay } = await import("./usage_day_queries");
  const { recordUsageDay, ON_TIME_MS } = await import("./usage_day");

  const HOUR = 3600_000, DAY = 24 * HOUR;
  // Sunday 25 March 2001; Prague moved from 02:00 to 03:00 that night.
  const end = new Date("2001-03-26T00:00:00Z");
  const before = (ms: number) => new Date(end.getTime() - ms);
  const mark = randomUUID();
  const userIDs: string[] = [];
  const person = async (values: Partial<typeof t.user.$inferInsert> = {}, zone?: string) => {
    const id = `${mark}-${userIDs.length}`;
    await db.insert(t.user).values({ id, name: `Private ${id}`, email: values.isExternal ? `${id}@federated.invalid` : `${id}@example.test`, createdAt: before(200 * DAY), ...values });
    userIDs.push(id);
    if (zone) await db.insert(t.userSettings).values({ id, timezone: zone });
    return id;
  };
  const WEB = "Mozilla/5.0 (Windows NT 10.0) Chrome/140 Safari/537", IPHONE = "Musubi/42 CFNetwork/1568 Darwin/24.0.0", ANDROID = "okhttp/4.12.0";
  const seen = (userId: string, updatedAt: Date, userAgent: string | null = WEB) => db.insert(t.session)
    .values({ id: randomUUID(), token: randomUUID(), userId, updatedAt, createdAt: updatedAt, expiresAt: new Date(updatedAt.getTime() + 7 * DAY), userAgent });
  const calendar = async (creatorID: string, members: string[] = []) => {
    const id = randomUUID();
    await db.insert(t.calendars).values({ id, creatorID, name: "Private calendar", color: "#123456" });
    await db.insert(t.calendarMembers).values([creatorID, ...members].map(userID => ({ calendarID: id, userID })));
    return id;
  };
  const event = async (creatorID: string, values: Partial<typeof t.events.$inferInsert> = {}) => {
    const id = randomUUID();
    const start = values.start ?? new Date("1999-01-01T00:00:00Z");
    await db.insert(t.events).values({ id, creatorID, title: "Private title", color: "#123456", organizer: "Private", start, end: start, createdAt: before(300 * DAY), ...values });
    return id;
  };
  const outbox = (userID: string, eventID: string, values: Partial<typeof t.eventOutbox.$inferInsert> = {}) => db.insert(t.eventOutbox).values({
    id: randomUUID(), actorID: userID, mutationID: randomUUID(), position: 0, eventID, revision: 1, calendarID: randomUUID(), externalCalendarLinkID: randomUUID(),
    provider: "google", userID, accountID: "private-account", externalCalendarID: "private-calendar", action: "create", payload: {} as never, createdAt: before(HOUR), ...values });
  const imported = async (eventID: string, calendarID: string) => db.insert(t.externalEvents)
    .values({ provider: "google", eventID, calendarID, externalCalendarID: "private", externalEventID: randomUUID() });

  type Counts = Awaited<ReturnType<typeof countUsageDay>>;
  const pick = (counts: Counts, name: string): Record<string, number[]> => Object.fromEntries(counts.filter(count => count.name === name && count.value)
    .map(count => [Object.keys(count.labels).sort().map(label => count.labels[label]).join(" "), [count.value, count.people]]).sort());
  const savedCursor = await t.getDispatchCursor("usage-day");
  const clearCursor = () => db.delete(t.dispatchCursors).where(eq(t.dispatchCursors.name, "usage-day"));
  try {
    const prior = await countUsageDay(end, true);
    /** Numbers without a date hold whatever other suites left; only the change counts. */
    const grown = (counts: Counts, name: string) => {
      const old = pick(prior, name);
      return Object.fromEntries(Object.entries(pick(counts, name)).map(([key, [value]]) => [key, value - (old[key]?.[0] ?? 0)]).filter(([, value]) => value));
    };

    // --- People: the edges of the day, and who is not a person here -----------
    const [ann, bob, cyd, dan, eve] = [await person({}, "Europe/Prague"), await person({}, "America/Los_Angeles"), await person(), await person(), await person()];
    await seen(ann, before(DAY));                              // first moment of the day
    await seen(ann, before(HOUR), IPHONE);                     // twice, on two devices
    await seen(bob, new Date(end.getTime() + 2_000), ANDROID); // moved past midnight before the count
    await seen(cyd, before(DAY + 1));                          // last moment of the day before
    await seen(dan, before(7 * DAY), null);
    await seen(eve, before(7 * DAY + 1));
    await seen(await person(), before(HOUR), "Googlebot/2.1 (+http://www.google.com/bot.html)");
    const shadow = await person({ isExternal: true });
    await seen(shadow, before(HOUR));
    await seen(await person({ isAnonymous: true }), before(HOUR));
    await seen(await person({ homeServer: "https://other.example" }), before(HOUR));

    // --- Joining: returned means seen at least a day after joining ------------
    await person({ createdAt: before(DAY) });
    await person({ createdAt: before(1) });
    await person({ createdAt: end });
    const returned = await person({ createdAt: before(3 * DAY) });
    await seen(returned, before(2 * DAY));
    const once = await person({ createdAt: before(3 * DAY) });
    await seen(once, before(3 * DAY - HOUR));
    await person({ createdAt: before(7 * DAY) });      // 6 days before the finished day
    await person({ createdAt: before(30 * DAY) });     // 29
    await person({ createdAt: before(90 * DAY) });     // 89
    await person({ createdAt: before(90 * DAY + 1) });
    const deleted = await person({ createdAt: before(HOUR) });
    await seen(deleted, before(HOUR));
    await db.delete(t.user).where(eq(t.user.id, deleted));

    // --- Sharing: a member from another server makes a calendar shared --------
    const pair = await calendar(ann, [shadow]);
    await calendar(ann, [bob, cyd]);
    await calendar(dan);

    // --- Connections ----------------------------------------------------------
    const link = (userID: string, provider: string, disabled = false) => db.insert(t.externalCalendars)
      .values({ provider, userID, accountID: randomUUID(), externalCalendarID: randomUUID(), disabled });
    await link(ann, "google"); await link(ann, "google"); await link(bob, "google"); await link(cyd, "caldav"); await link(dan, "microsoft", true);
    const signIn = (userId: string, syncStatus: "active" | "reconnect_required") => db.insert(t.account)
      .values({ id: randomUUID(), accountId: randomUUID(), providerId: "google", userId, syncStatus, updatedAt: end });
    await signIn(ann, "active"); await signIn(bob, "active"); await signIn(bob, "reconnect_required");

    // --- New events: 00:30 UTC is 01:30 in Prague, 01:30 UTC is already 03:30 --
    await event(ann, { createdAt: new Date("2001-03-25T00:30:00Z") });
    await event(ann, { createdAt: new Date("2001-03-25T01:30:00Z") });
    await event(bob, { createdAt: new Date("2001-03-25T01:30:00Z"), deletedAt: before(1) }); // Saturday 17:30 in Los Angeles
    const sent = await event(ann, { createdAt: before(1) });
    await imported(sent, pair); await outbox(ann, sent, { status: "completed" });
    const received1 = await event(ann, { createdAt: before(HOUR) });
    await imported(received1, pair);
    await event(ann, { createdAt: end });
    await event(shadow, { createdAt: before(HOUR) });
    const series = await event(ann, { recurrence: "FREQ=DAILY", start: before(5 * HOUR) });
    await event(ann, { createdAt: before(HOUR), start: before(5 * HOUR), seriesID: series, originalStart: { kind: "instant", instant: before(5 * HOUR).toISOString() } as never });

    // --- Planned time: the event's own clock, else its person's ----------------
    await event(ann, { start: new Date("2001-03-25T00:30:00Z") });                       // 01:30 Sunday
    await event(ann, { start: new Date("2001-03-25T22:30:00Z") });                       // 00:30 Monday, the next day
    await event(bob, { start: new Date("2001-03-26T03:00:00Z") });                       // 19:00 Sunday
    await event(ann, { start: new Date("2001-03-25T14:00:00Z"), timeModel: { kind: "zoned", timeZone: "Asia/Tokyo", startLocal: "2001-03-25T23:00", endLocal: "2001-03-25T23:30" } });
    await event(ann, { start: before(5 * HOUR), isAllDay: true });
    await event(ann, { start: before(5 * HOUR), isCanceled: true });
    await event(ann, { start: before(5 * HOUR), deletedAt: before(1) });

    // --- Writes, tasks and features -------------------------------------------
    for (const status of ["not-needed", "conflict", "blocked", "not-written", "cancelled", "retry"] as const) await outbox(bob, series, { action: "update", status });
    await outbox(bob, series, { action: "update", createdAt: before(DAY + 1) });
    await db.insert(t.tasks).values({ id: randomUUID(), creatorID: ann, calendarID: pair, title: "Private task", createdAt: before(HOUR) });
    await db.insert(t.taskMutations).values({ actorID: ann, mutationID: randomUUID(), taskID: randomUUID(), revision: 1, operation: "create", createdAt: before(27 * DAY) });
    await db.insert(t.eventUsers).values([{ eventID: series, userID: ann, updatedAt: before(HOUR) }, { eventID: series, userID: cyd, status: "maybe", updatedAt: before(HOUR) }]);
    await db.insert(t.eventReminders).values({ eventID: series, userID: dan, rule: { minutesBefore: 10 } as never, updatedAt: before(29 * DAY) });

    const counts = await countUsageDay(end, true);
    assert.deepEqual(pick(counts, "musubi_usage_active_people"), { day: [2, 2], week: [6, 6] });
    assert.deepEqual(pick(counts, "musubi_usage_active_people_by_client"), { app: [2, 2], unknown: [1, 1], web: [4, 4] });
    assert.deepEqual(pick(counts, "musubi_usage_new_people"), { "": [2, 2] });
    assert.deepEqual(pick(counts, "musubi_usage_joined_people"), { "1-6 no": [2, 2], "1-6 yes": [1, 1], "7-29 no": [1, 1], "30-89 no": [1, 1] });
    assert.deepEqual(grown(counts, "musubi_usage_sharing_people"), { "": 3 });
    assert.deepEqual(grown(counts, "musubi_usage_shared_calendars"), { 2: 1, "3-5": 1 });
    assert.deepEqual(grown(counts, "musubi_usage_connected_people"), { "caldav active": 1, "google active": 1, "google reconnect_required": 1 });
    assert.deepEqual(pick(counts, "musubi_usage_new_events"), { musubi: [4, 2], provider: [1, 1] });
    assert.deepEqual(pick(counts, "musubi_usage_new_tasks"), { musubi: [1, 1] });
    assert.deepEqual(pick(counts, "musubi_usage_created_events_by_hour"), { "01": [2, 1], "03": [1, 1], 17: [1, 1] }, "the skipped hour stays empty");
    assert.deepEqual(pick(counts, "musubi_usage_created_events_by_weekday"), { mon: [1, 1], sat: [1, 1], sun: [2, 1] });
    assert.deepEqual(pick(counts, "musubi_usage_planned_events_by_hour"), { "01": [1, 1], 19: [1, 1], 23: [1, 1] });
    assert.deepEqual(pick(counts, "musubi_usage_planned_events_by_weekday"), { sun: [3, 2] });
    assert.deepEqual(pick(counts, "musubi_usage_events_held"), { "": [3, 2] });
    assert.deepEqual(pick(counts, "musubi_usage_provider_writes"), {
      "google cancelled": [1, 1], "google conflict": [1, 1], "google done": [2, 2], "google failed": [2, 1], "google open": [1, 1] });
    assert.deepEqual(pick(counts, "musubi_usage_feature_people"), { events: [2, 2], rsvp: [1, 1], tasks: [1, 1] });
    const late = await countUsageDay(end, false);
    assert.deepEqual(late, counts.filter(count => !/active_people|joined_people/.test(count.name)), "a late count leaves out only who was seen");

    // --- One sample per number and day -----------------------------------------
    await clearCursor();
    const record = (now: number, count?: typeof countUsageDay) => Sentry.withIsolationScope(async (scope) => {
      scope.setUser({ id: ann, email: "private@example.test", username: "Private name", ip_address: "192.0.2.1" });
      const from = received.length;
      const result = await recordUsageDay(new Date(now), count).catch((error: Error) => error.message);
      await Sentry.flush(5_000);
      const samples = received.slice(from);
      assert.equal(new Set(samples.map(item => JSON.stringify([item.name, Object.entries(item.attributes).filter(([key]) => !key.startsWith("sentry."))]))).size, samples.length, "no series twice");
      return { result, samples };
    });
    const complete = (samples: Item[]) => Object.fromEntries(samples.filter(item => item.name === "musubi_usage_snapshot_complete").map(item => [item.attributes.part.value, item.value]));
    const values = (samples: Item[], name: string, label: string) => Object.fromEntries(samples.filter(item => item.name === name).map(item => [item.attributes[label].value, item.value]));

    // Two at the same moment: both count, one publishes.
    const same = await Promise.all([recordUsageDay(new Date(end.getTime() + 5_000)), recordUsageDay(new Date(end.getTime() + 5_000))]);
    await Sentry.flush(5_000);
    assert.deepEqual(same.sort(), ["done before", "recorded"]);
    assert.deepEqual(complete(received), { people: 1, content: 1, sync: 0 }, "the process did not see the day begin");
    assert.deepEqual(values(received, "musubi_usage_active_people", "window"), { week: 6 }, "two people on the day are too few to publish");
    assert.equal(received.filter(item => item.name === "musubi_usage_active_people").length, 1);
    assert.match(await metricsRegistry.metrics(), /musubi_usage_active_people\{window="week",service="api"\} 6\n/, "Prometheus reads the same number");
    assert.deepEqual(await record(end.getTime() + 60_000), { result: "done before", samples: [] }, "a restart sends nothing");

    // The next day: this process saw it begin, so it knows the day's runs.
    for (let index = 0; index < 5; index++) await link(await person(), "microsoft");
    for (let index = 0; index < 3; index++) recordSyncRun("microsoft", "success", 1);
    const next = await record(end.getTime() + DAY + 5_000);
    assert.equal(next.result, "recorded");
    assert.deepEqual(complete(next.samples), { people: 1, content: 1, sync: 1 });
    assert.equal(next.samples.find(item => item.name === "musubi_usage_sync_runs" && item.attributes.provider.value === "microsoft" && item.attributes.outcome.value === "success")?.value, 3);

    // Too late to tell who was seen: those numbers stay empty, and it says so.
    const tardy = await record(end.getTime() + 2 * DAY + ON_TIME_MS + 1);
    assert.equal(tardy.result, "recorded");
    assert.deepEqual(complete(tardy.samples), { people: 0, content: 1, sync: 0 });
    assert.ok(!tardy.samples.some(item => /active_people|joined_people|sync_runs/.test(item.name)));
    assert.ok(tardy.samples.some(item => item.name === "musubi_usage_new_events"));
    assert.doesNotMatch(await metricsRegistry.metrics(), /musubi_usage_active_people\{/, "yesterday's number does not stand in for it");

    // A failed count is an incomplete day, reported once.
    const failed = await record(end.getTime() + 3 * DAY + 5_000, async () => { throw new Error("statement timeout"); });
    assert.equal(failed.result, "statement timeout");
    assert.deepEqual(complete(failed.samples), { people: 0, content: 0, sync: 0 });
    assert.equal(failed.samples.length, 3);

    // --- Nothing private left --------------------------------------------------
    const allowed = new Set(["window", "client", "joined_days_ago", "seen", "members", "provider", "state", "origin", "outcome", "result", "feature", "hour", "weekday", "part",
      "sentry.release", "sentry.environment", "sentry.sdk.name", "sentry.sdk.version", "sentry.timestamp.sequence"]);
    for (const item of received) for (const key of Object.keys(item.attributes)) assert.ok(allowed.has(key), key);
    assert.doesNotMatch(JSON.stringify(received), new RegExp(`${mark}|private|example\\.test|192\\.0\\.2`, "i"));

    // --- A Rustrak that is down changes nothing here -----------------------------
    rustrak.closeAllConnections();
    await new Promise(resolve => rustrak.close(resolve));
    assert.equal((await record(end.getTime() + 4 * DAY + 5_000)).result, "recorded");
    console.log("usage statistics PostgreSQL integration: definitions, one sample per day, gaps and privacy passed");
  } finally {
    await clearCursor();
    if (savedCursor) await t.setDispatchCursor("usage-day", savedCursor);
    // An occurrence points at its series, so it goes first.
    await db.delete(t.events).where(and(inArray(t.events.creatorID, userIDs), eq(t.events.title, "Private title"), isNotNull(t.events.seriesID)));
    await db.delete(t.user).where(inArray(t.user.id, userIDs));
  }
}
main().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
