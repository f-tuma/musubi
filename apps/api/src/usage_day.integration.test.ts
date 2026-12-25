// Definitions of the usage statistics on a small made-up database, and what
// reaches a Rustrak: one sample per number and period, with nothing private.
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
  const { and, eq, inArray, isNotNull, sql } = await import("drizzle-orm");
  const t = await import("@musubi/db");
  const { db } = t;
  const { metricsRegistry } = await import("./metrics");
  const { countUsage } = await import("./usage_day_queries");
  const { recordUsageSyncRun, watchSyncRuns } = await import("./usage_sync");
  const { recordUsage, startUsage, ON_TIME_MS } = await import("./usage_day");
  const { stopHere } = await import("./stop_signal.fixture");

  const HOUR = 3600_000, DAY = 24 * HOUR;
  // Sunday 25 March 2001, and the week from Monday the 19th that ends with it.
  // Prague moved from 02:00 to 03:00 that night.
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
  /** As a sync stores it: without anybody's answer. */
  const synced = async (creatorID: string, values: Partial<typeof t.events.$inferInsert> = {}) => {
    const id = randomUUID();
    const start = values.start ?? new Date("1999-01-01T00:00:00Z");
    await db.insert(t.events).values({ id, creatorID, title: "Private title", color: "#123456", organizer: "Private", start, end: start, createdAt: before(300 * DAY), ...values });
    return id;
  };
  /** As a person creates it: with their own answer from the same moment. */
  const event = async (creatorID: string, values: Partial<typeof t.events.$inferInsert> = {}) => {
    const id = await synced(creatorID, values);
    const createdAt = values.createdAt ?? before(300 * DAY);
    await db.insert(t.eventUsers).values({ eventID: id, userID: creatorID, createdAt, updatedAt: createdAt });
    return id;
  };
  const outbox = (userID: string, eventID: string, values: Partial<typeof t.eventOutbox.$inferInsert> = {}) => db.insert(t.eventOutbox).values({
    id: randomUUID(), actorID: userID, mutationID: randomUUID(), position: 0, eventID, revision: 1, calendarID: randomUUID(), externalCalendarLinkID: randomUUID(),
    provider: "google", userID, accountID: "private-account", externalCalendarID: "private-calendar", action: "create", payload: {} as never, createdAt: before(HOUR), ...values });
  const imported = async (eventID: string, calendarID: string) => db.insert(t.externalEvents)
    .values({ provider: "google", eventID, calendarID, externalCalendarID: "private", externalEventID: randomUUID() });

  type Counts = Awaited<ReturnType<typeof countUsage>>;
  const pick = (counts: Counts, name: string): Record<string, number[]> => Object.fromEntries(counts.filter(count => count.name === name && count.value)
    .map(count => [Object.keys(count.labels).sort().map(label => count.labels[label]).join(" "), [count.value, count.people]]).sort());
  const CURSORS = ["usage-day", "usage-week"];
  const savedCursors = await Promise.all(CURSORS.map(async name => [name, await t.getDispatchCursor(name)] as const));
  const clearCursors = () => db.delete(t.dispatchCursors).where(inArray(t.dispatchCursors.name, CURSORS));
  try {
    const prior = await countUsage("day", end, true);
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
    await seen(cyd, before(HOUR), null);                       // and a client that does not say what it is
    await seen(dan, before(7 * DAY), null);
    await seen(eve, before(7 * DAY + 1));
    await seen(await person(), before(HOUR), "Googlebot/2.1 (+http://www.google.com/bot.html)");
    const shadow = await person({ isExternal: true });
    await seen(shadow, before(HOUR));
    await seen(await person({ isAnonymous: true }), before(HOUR));
    await seen(await person({ homeServer: "https://other.example" }), before(HOUR));

    // --- Joining: returned means seen in the week and a day after joining -----
    await person({ createdAt: before(7 * DAY) });      // first moment of the week
    await person({ createdAt: before(1) });            // and its last
    await person({ createdAt: end });
    const returned = await person({ createdAt: before(7 * DAY + 1) });
    await seen(returned, before(6 * DAY + 1));
    const once = await person({ createdAt: before(7 * DAY + 1) });
    await seen(once, before(6 * DAY + 2));
    await person({ createdAt: before(14 * DAY) });     // still the week before
    await person({ createdAt: before(14 * DAY + 1) }); // two weeks before: in no group
    await person({ createdAt: before(35 * DAY) });     // four weeks before
    await person({ createdAt: before(85 * DAY) });     // twelve
    await person({ createdAt: before(91 * DAY + 1) });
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
    // What only arrived through a sync stays out: passed on to another provider, answered later, or disconnected since.
    const passedOn = await synced(ann, { createdAt: before(HOUR) });
    await imported(passedOn, pair); await outbox(ann, passedOn, { status: "completed" });
    const answered = await synced(ann, { createdAt: before(HOUR) });
    await imported(answered, pair);
    await db.insert(t.eventUsers).values({ eventID: answered, userID: ann, createdAt: before(HOUR - 1), updatedAt: before(HOUR - 1) });
    await synced(ann, { createdAt: before(HOUR) });
    await event(ann, { createdAt: end });
    await event(ann, { createdAt: before(7 * DAY) });  // Monday the 19th, 01:00 in Prague
    await event(ann, { createdAt: before(7 * DAY + 1) });
    await event(shadow, { createdAt: before(HOUR) });
    const series = await event(ann, { recurrence: "FREQ=DAILY", start: before(5 * HOUR) });
    await event(ann, { createdAt: before(HOUR), start: before(5 * HOUR), seriesID: series, originalStart: { kind: "instant", instant: before(5 * HOUR).toISOString() } as never });

    // --- Planned time: the event's own clock, else its person's ----------------
    await event(ann, { start: new Date("2001-03-25T00:30:00Z") });                       // 01:30 Sunday
    await event(ann, { start: new Date("2001-03-18T23:00:00Z") });                       // 00:00 Monday the 19th
    await event(ann, { start: new Date("2001-03-18T22:59:00Z") });                       // 23:59 Sunday, the week before
    await event(ann, { start: new Date("2001-03-25T22:30:00Z") });                       // 00:30 Monday, the next day
    await event(bob, { start: new Date("2001-03-26T03:00:00Z") });                       // 19:00 Sunday
    await event(ann, { start: new Date("2001-03-25T14:00:00Z"), timeModel: { kind: "zoned", timeZone: "Asia/Tokyo", startLocal: "2001-03-25T23:00", endLocal: "2001-03-25T23:30" } });
    await event(ann, { start: before(5 * HOUR), isAllDay: true });
    await event(ann, { start: before(5 * HOUR), isCanceled: true });
    await event(ann, { start: before(5 * HOUR), deletedAt: before(1) });
    // A sync may have moved what was changed since; what nobody changed counts, also when it reached a provider.
    await synced(ann, { start: before(5 * HOUR) });
    await imported(await event(ann, { start: new Date("2001-03-25T08:00:00Z") }), pair); // 10:00 Sunday
    await imported(await event(ann, { start: before(5 * HOUR), revision: 2 }), pair);
    await outbox(ann, await event(ann, { start: before(5 * HOUR), revision: 2 }), { createdAt: before(2 * DAY) });
    // Changed since, without a provider row: a sync may have moved it and its rows are gone since.
    await event(ann, { start: new Date("2001-03-25T09:00:00Z"), revision: 2 });          // 11:00 Sunday

    // --- Writes, tasks and features -------------------------------------------
    for (const status of ["not-needed", "conflict", "blocked", "not-written", "cancelled", "retry"] as const) await outbox(bob, series, { action: "update", status });
    await outbox(bob, series, { action: "update", createdAt: before(DAY + 1) });
    const task = async (values: Partial<typeof t.taskMutations.$inferInsert>[]) => {
      const id = randomUUID();
      await db.insert(t.tasks).values({ id, creatorID: ann, calendarID: pair, title: "Private task", createdAt: before(HOUR) });
      for (const value of values) await db.insert(t.taskMutations).values({ actorID: ann, mutationID: randomUUID(), taskID: id, revision: 1, operation: "create", createdAt: before(7 * DAY), ...value });
    };
    await task([{}]);
    await task([]); // arrived through a sync, as did the next: changed here, and a copy of it refused
    await task([{ operation: "update" }, { operation: "fork", forkOutcome: "not-committed" }]);
    await db.update(t.eventUsers).set({ updatedAt: before(HOUR) }).where(eq(t.eventUsers.eventID, series));
    await db.insert(t.eventUsers).values([{ eventID: series, userID: cyd, status: "maybe", updatedAt: before(HOUR) }]);
    await db.insert(t.eventReminders).values({ eventID: series, userID: dan, rule: { minutesBefore: 10 } as never, updatedAt: before(7 * DAY + 1) });

    const counts = await countUsage("day", end, true), week = await countUsage("week", end, true);
    assert.deepEqual(pick(counts, "musubi_usage_active_people"), { "": [3, 3] });
    assert.deepEqual(pick(counts, "musubi_usage_active_people_by_client"), { app: [1, 1], both: [1, 1], unknown: [1, 1] });
    // Ann, Bob and Cyd on Sunday, Dan at the first moment of Monday, two who joined earlier on Monday too; Eve came too early.
    assert.deepEqual(pick(week, "musubi_usage_active_people_week"), { "": [6, 6] });
    assert.deepEqual(week.find(count => count.name === "musubi_usage_active_people_week")!.lastSeen, [3, 0, 0, 0, 0, 0, 3]);
    assert.deepEqual(pick(week, "musubi_usage_new_people"), { "": [2, 2] });
    assert.deepEqual(pick(week, "musubi_usage_joined_people"), { "1 no": [2, 2], "1 yes": [1, 1], "4 no": [1, 1], "12 no": [1, 1] });
    assert.deepEqual(grown(counts, "musubi_usage_sharing_people"), { "": 3 });
    assert.deepEqual(grown(counts, "musubi_usage_shared_calendars"), { 2: 1, "3-5": 1 });
    assert.deepEqual(grown(counts, "musubi_usage_connected_people"), { caldav: 1, google: 2 });
    assert.deepEqual(grown(counts, "musubi_usage_reconnect_people"), { google: 1 });
    assert.deepEqual(pick(counts, "musubi_usage_new_events"), { "": [4, 2] });
    assert.deepEqual(pick(counts, "musubi_usage_new_tasks"), { "": [1, 1] });
    assert.deepEqual(pick(week, "musubi_usage_created_events_by_hour"), { "01": [3, 1], "03": [1, 1], 17: [1, 1] }, "the skipped hour stays empty");
    assert.ok(week.filter(count => count.name === "musubi_usage_created_events_by_hour").every(count => count.leftOutBeside), "one of the week's days is small");
    assert.deepEqual(pick(week, "musubi_usage_planned_events_by_hour"), { "00": [1, 1], "01": [1, 1], 10: [1, 1], 19: [1, 1], 23: [1, 1] });
    assert.deepEqual(pick(week, "musubi_usage_planned_events_by_weekday"), { mon: [1, 1], sun: [4, 2] });
    assert.deepEqual(pick(counts, "musubi_usage_provider_writes"), {
      "google cancelled": [1, 1], "google conflict": [1, 1], "google done": [3, 2], "google failed": [2, 1], "google open": [1, 1] });
    assert.deepEqual(pick(week, "musubi_usage_feature_people"), { events: [2, 2], rsvp: [1, 1], tasks: [1, 1] });
    assert.deepEqual(await countUsage("day", end, false), counts.filter(count => !/active_people/.test(count.name)), "a late count leaves out only who was seen");
    assert.deepEqual(await countUsage("week", end, false), week.filter(count => !/active_people|joined_people|feature_people/.test(count.name)), "and what keeps only its last use");
    // Nobody can be counted in two weeks: the next one begins where this one ends.
    assert.deepEqual(pick(await countUsage("week", new Date(end.getTime() + 7 * DAY), false), "musubi_usage_new_people"), { "": [1, 1] });

    // --- The real writers: a person's event and task, and the same from a sync ---
    const home = (await t.createCalendar({ creatorID: eve, name: "Private calendar", color: "#123456" })).id;
    const written = { title: "Private title", color: "#123456", organizer: "Private", start: new Date("2001-02-01T09:00:00Z"), end: new Date("2001-02-01T10:00:00Z"), isAllDay: false, description: null, location: null, recurrence: null, url: null };
    await t.createEvent({ id: randomUUID(), creatorID: eve, ...written }, [home]);
    assert.equal(await t.upsertExternalEvent("google", eve, home, "private", randomUUID(), written, '"v1"'), true);
    await t.createTask({ id: randomUUID(), creatorID: eve, calendarID: home, title: "Private task" });
    assert.equal(await t.upsertExternalTask("google", eve, home, "private", randomUUID(), { title: "Private task", description: null, status: "needs-action", start: null, due: null,
      isAllDay: false, completedAt: null, percentComplete: 0, priority: 0, recurrence: null, relatedTo: null, sequence: 0, url: null }), true);
    // Created moments ago; moved back as they are, by the same interval.
    const back = sql`now()::timestamp - ${"2001-02-01T12:30:00"}::timestamp`;
    await db.transaction(async (tx) => {
      const own = tx.select({ id: t.events.id }).from(t.events).where(eq(t.events.creatorID, eve));
      await tx.update(t.eventUsers).set({ createdAt: sql`${t.eventUsers.createdAt} - (${back})` }).where(inArray(t.eventUsers.eventID, own));
      await tx.update(t.events).set({ createdAt: sql`${t.events.createdAt} - (${back})` }).where(eq(t.events.creatorID, eve));
      await tx.update(t.tasks).set({ createdAt: sql`${t.tasks.createdAt} - (${back})` }).where(eq(t.tasks.creatorID, eve));
    });
    assert.equal((await db.select().from(t.events).where(eq(t.events.creatorID, eve))).length, 2);
    assert.equal((await db.select().from(t.tasks).where(eq(t.tasks.creatorID, eve))).length, 2);
    const real = await countUsage("day", new Date("2001-02-02T00:00:00Z"), false), realWeek = await countUsage("week", new Date("2001-02-05T00:00:00Z"), false);
    assert.deepEqual(pick(real, "musubi_usage_new_events"), { "": [1, 1] });
    assert.deepEqual(pick(real, "musubi_usage_new_tasks"), { "": [1, 1] });
    assert.deepEqual(pick(realWeek, "musubi_usage_created_events_by_hour"), { 12: [1, 1] });
    assert.deepEqual(pick(realWeek, "musubi_usage_planned_events_by_hour"), { "09": [1, 1] });

    // --- One sample per number and period --------------------------------------
    await clearCursors();
    watchSyncRuns(end.getTime() - HOUR);
    for (let index = 0; index < 3; index++) await seen(await person(), before(HOUR));
    const record = (now: number, count?: typeof countUsage, period: "day" | "week" = "day") => Sentry.withIsolationScope(async (scope) => {
      scope.setUser({ id: ann, email: "private@example.test", username: "Private name", ip_address: "192.0.2.1" });
      const from = received.length;
      const result = await recordUsage(period, new Date(now), count).catch((error: Error) => error.message);
      await Sentry.flush(5_000);
      const samples = received.slice(from);
      assert.equal(new Set(samples.map(item => JSON.stringify([item.name, Object.entries(item.attributes).filter(([key]) => !key.startsWith("sentry."))]))).size, samples.length, "no series twice");
      return { result, samples };
    });
    const complete = (samples: Item[]) => Object.fromEntries(samples.filter(item => item.name === "musubi_usage_snapshot_complete").map(item => [item.attributes.part.value, item.value]));
    const values = (samples: Item[], name: string, label: string) => Object.fromEntries(samples.filter(item => item.name === name).map(item => [item.attributes[label].value, item.value]));

    // Two at the same moment: both count, one publishes.
    const same = await Promise.all([recordUsage("day", new Date(end.getTime() + 5_000)), recordUsage("day", new Date(end.getTime() + 5_000))]);
    await Sentry.flush(5_000);
    assert.deepEqual(same.sort(), ["done before", "recorded"]);
    assert.deepEqual(complete(received), { people: 1, content: 1, sync: 0 }, "the process did not see the day begin");
    assert.deepEqual(received.filter(item => item.name === "musubi_usage_active_people").map(item => item.value), [6]);
    assert.ok(!received.some(item => item.name === "musubi_usage_active_people_by_client"), "three parts of one person and one of three are all too few");
    assert.match(await metricsRegistry.metrics(), /musubi_usage_active_people\{service="api"\} 6\n/, "Prometheus reads the same number");
    assert.deepEqual(await record(end.getTime() + 60_000), { result: "done before", samples: [] }, "a restart sends nothing");

    // The week goes out once, next to the day and not again on the days after it.
    const weekly = await record(end.getTime() + 5_000, undefined, "week");
    assert.equal(weekly.result, "recorded");
    assert.deepEqual(complete(weekly.samples), { week_people: 1, week_content: 1 });
    assert.deepEqual(values(weekly.samples, "musubi_usage_feature_people", "feature"), { reminders: 0 }, "one and two people are too few");
    // This process counted only the Sunday of 6. The week's 9 would show that a small day before it had 3 or 4.
    assert.ok(!weekly.samples.some(item => item.name === "musubi_usage_active_people_week"));
    for (const days of [0, 1, 6]) assert.deepEqual(await record(end.getTime() + days * DAY + 60_000, undefined, "week"), { result: "done before", samples: [] });
    assert.match(await metricsRegistry.metrics(), /musubi_usage_active_people\{service="api"\} 6\n/, "the week leaves the day's gauges alone");

    // The next day: this process saw it begin, so it knows the day's runs.
    for (let index = 0; index < 5; index++) recordUsageSyncRun(`runner-${index}`, "microsoft", "success", end.getTime() + HOUR);
    for (let index = 0; index < 9; index++) recordUsageSyncRun("runner-0", "microsoft", "failed", end.getTime() + HOUR);
    const next = await record(end.getTime() + DAY + 5_000);
    assert.equal(next.result, "recorded");
    assert.deepEqual(complete(next.samples), { people: 1, content: 1, sync: 1 });
    assert.deepEqual(values(next.samples.filter(item => item.attributes.provider?.value === "microsoft"), "musubi_usage_sync_runs", "outcome"),
      { success: 5, deferred: 0 }, "nine failures of one person are not published");
    assert.match(await metricsRegistry.metrics(), /musubi_usage_feature_people\{feature="reminders",service="api"\} 0\n/, "the day leaves the week's gauges alone");

    // Too late to tell who was seen: those numbers stay empty, and it says so.
    const tardy = await record(end.getTime() + 2 * DAY + ON_TIME_MS + 1);
    assert.equal(tardy.result, "recorded");
    assert.deepEqual(complete(tardy.samples), { people: 0, content: 1, sync: 1 });
    assert.ok(!tardy.samples.some(item => /active_people/.test(item.name)));
    assert.ok(tardy.samples.some(item => item.name === "musubi_usage_new_events"));
    assert.match(await metricsRegistry.metrics(), /musubi_usage_active_people\{service="api"\} Nan\n/, "yesterday's number does not stand in for it");

    // A failed count is an incomplete day, reported once.
    const failed = await record(end.getTime() + 3 * DAY + 5_000, async () => { throw new Error("statement timeout"); });
    assert.equal(failed.result, "statement timeout");
    assert.deepEqual(complete(failed.samples), { people: 0, content: 0, sync: 0 });
    assert.equal(failed.samples.length, 3);

    // A week found days later still says what was made in it.
    const lateWeek = await record(end.getTime() + 9 * DAY, undefined, "week");
    assert.equal(lateWeek.result, "recorded");
    assert.deepEqual(complete(lateWeek.samples), { week_people: 0, week_content: 1 });
    assert.ok(!lateWeek.samples.some(item => /active_people|joined_people|feature_people/.test(item.name)));

    // --- Nothing private left --------------------------------------------------
    const allowed = new Set(["client", "joined_weeks_ago", "seen", "members", "provider", "outcome", "result", "feature", "hour", "weekday", "part",
      "sentry.release", "sentry.environment", "sentry.sdk.name", "sentry.sdk.version", "sentry.timestamp.sequence"]);
    for (const item of received) for (const key of Object.keys(item.attributes)) assert.ok(allowed.has(key), key);
    assert.doesNotMatch(JSON.stringify(received), new RegExp(`${mark}|private|runner|example\\.test|192\\.0\\.2`, "i"));

    // --- A Rustrak that is down changes nothing here -----------------------------
    rustrak.closeAllConnections();
    await new Promise(resolve => rustrak.close(resolve));
    assert.equal((await record(end.getTime() + 4 * DAY + 5_000)).result, "recorded");

    // --- A server that stops leaves the day to the next one ---------------------
    await clearCursors();
    stopHere();
    const { setTimeout: wait } = globalThis;
    const planned = new Promise<void>(resolve => {
      globalThis.setTimeout = ((run: () => void, ms?: number) => {
        if ((ms ?? 0) < HOUR) return wait(run, ms);
        resolve();
      }) as typeof setTimeout;
    });
    startUsage();
    await planned;
    globalThis.setTimeout = wait;
    assert.deepEqual(await Promise.all(CURSORS.map(name => t.getDispatchCursor(name))), [null, null]);
    console.log("usage statistics PostgreSQL integration: definitions, one sample per period, gaps and privacy passed");
  } finally {
    await clearCursors();
    for (const [name, value] of savedCursors) if (value) await t.setDispatchCursor(name, value);
    // An occurrence points at its series, so it goes first.
    await db.delete(t.events).where(and(inArray(t.events.creatorID, userIDs), eq(t.events.title, "Private title"), isNotNull(t.events.seriesID)));
    await db.delete(t.user).where(inArray(t.user.id, userIDs));
  }
}
main().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
