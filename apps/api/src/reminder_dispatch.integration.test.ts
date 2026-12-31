import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { resolveReminders } from "@musubi/calendar";
import { occurrenceKey } from "@musubi/types";
import {
  db,
  user,
  events,
  calendarEvents,
  createCalendar,
  dispatchCursors,
  getDispatchCursor,
  getRemindersDocument,
  pushSubscriptions,
  saveUserSettings,
  setDispatchCursor,
  setEventReminder,
} from "@musubi/db";
import { config } from "@musubi/config";
import webpush from "web-push";
import { CURSOR_NAME, dispatchDueReminders, reminderEventsFor } from "./reminder_dispatch";
import { nonOverlapping } from "./scheduling";
import { stopHere } from "./stop_signal.fixture";

async function main() {
  assert.equal(process.env.ENVIRONMENT, "test");
  const userID = `reminder-time-${randomUUID()}`;
  await db
    .insert(user)
    .values({ id: userID, name: userID, email: `${userID}@example.test` });
  try {
    const home = await createCalendar({
      creatorID: userID,
      name: "Home",
      color: "red",
    });
    const copy = await createCalendar({
      creatorID: userID,
      name: "Copy",
      color: "red",
    });
    const base = {
      creatorID: userID,
      organizer: userID,
      originCalendarID: home.id,
      title: "Series",
      color: "red",
      isAllDay: false,
      start: new Date("2026-03-28T08:00:00Z"),
      end: new Date("2026-03-28T09:00:00Z"),
      recurrence: "FREQ=DAILY;COUNT=3",
    };
    const [master] = await db
      .insert(events)
      .values({
        ...base,
        id: randomUUID(),
        timeModel: {
          kind: "zoned",
          timeZone: "Europe/Prague",
          startLocal: "2026-03-28T09:00:00.000",
          endLocal: "2026-03-28T10:00:00.000",
        },
      })
      .returning();
    const originalStart = {
      kind: "instant" as const,
      value: "2026-03-29T07:00:00.000Z",
    };
    const [exception] = await db
      .insert(events)
      .values({
        ...base,
        id: randomUUID(),
        recurrence: null,
        seriesID: master.id,
        originalStart,
        start: new Date("2026-03-29T07:00:00Z"),
        end: new Date("2026-03-29T08:00:00Z"),
        timeModel: {
          kind: "zoned",
          timeZone: "Europe/Prague",
          startLocal: "2026-03-29T09:00:00.000",
          endLocal: "2026-03-29T10:00:00.000",
        },
      })
      .returning();
    await db
      .insert(calendarEvents)
      .values(
        [master, exception].flatMap((event) =>
          [home, copy].map((calendar) => ({
            eventID: event.id,
            calendarID: calendar.id,
          })),
        ),
      );
    await setEventReminder(userID, master.id, {
      minutesBefore: 30,
      allDay: null,
    });
    const from = new Date("2026-03-29T06:29:00Z"),
      to = new Date("2026-03-29T06:31:00Z");
    const document = await getRemindersDocument(userID);
    const resolve = async () =>
      resolveReminders({
        context: {
          timezone: "America/New_York",
          calendarOrder: [home.id, copy.id],
          calendarRules: document.calendars,
          eventRules: document.events,
          defaultRule: document.default,
        },
        events: await reminderEventsFor(
          userID,
          from,
          new Date(to.getTime() + 31 * 86400000),
        ),
        from,
        to,
      });
    const projected = await reminderEventsFor(
      userID,
      from,
      new Date("2026-04-30T00:00:00Z"),
    );
    assert.equal(
      projected.length,
      2,
      "calendar membership joins must not duplicate definitions",
    );
    const projectedException = projected.find(
      (event) => event.id === exception.id,
    )!;
    assert.deepEqual(projectedException.originalStart, originalStart);
    assert.equal(projectedException.seriesID, master.id);
    assert.deepEqual(projectedException.timeModel, exception.timeModel);
    assert.deepEqual(
      [...projectedException.calendars].sort(),
      [home.id, copy.id].sort(),
    );
    const due = await resolve();
    assert.equal(
      due.length,
      1,
      "exception inherits parent override across DST",
    );
    assert.equal(due[0].eventID, exception.id);
    assert.equal(
      due[0].occurrenceID,
      occurrenceKey({ seriesId: master.id, originalStart }),
    );
    assert.equal(due[0].dueAt.toISOString(), "2026-03-29T06:30:00.000Z");

    // Whatever kept it there, a subscription left by an ended session gets nothing.
    const endpoints = { ended: `https://push.example.test/${randomUUID()}`, kept: `https://push.example.test/${randomUUID()}` };
    await db.insert(pushSubscriptions).values([
      { userID, endpoint: endpoints.ended, auth: "a", p256dh: "p", sessionID: randomUUID() },
      { userID, endpoint: endpoints.kept, auth: "a", p256dh: "p" },
    ]);
    const { publicKey, privateKey } = webpush.generateVAPIDKeys();
    Object.assign(config.push, { vapidPublicKey: publicKey, vapidPrivateKey: privateKey, vapidSubject: "mailto:push@example.test" });
    const sent: string[] = [];
    webpush.sendNotification = async ({ endpoint }) => {
      sent.push(endpoint);
      return { statusCode: 201, body: "", headers: {} };
    };
    await db.delete(dispatchCursors).where(eq(dispatchCursors.name, CURSOR_NAME));
    await dispatchDueReminders(to);
    await db.delete(dispatchCursors).where(eq(dispatchCursors.name, CURSOR_NAME));
    assert.deepEqual(sent, [endpoints.kept]);
    assert.deepEqual(
      (await db.select().from(pushSubscriptions).where(eq(pushSubscriptions.userID, userID))).map(({ endpoint }) => endpoint),
      [endpoints.kept],
    );
    await db
      .update(events)
      .set({ isCanceled: true })
      .where(eq(events.id, exception.id));
    assert.deepEqual(
      await resolve(),
      [],
      "canceled exception suppresses the original reminder",
    );
    await db
      .update(events)
      .set({
        isCanceled: false,
        start: new Date("2026-06-01T07:00:00Z"),
        end: new Date("2026-06-01T08:00:00Z"),
        timeModel: {
          kind: "zoned",
          timeZone: "Europe/Prague",
          startLocal: "2026-06-01T09:00:00.000",
          endLocal: "2026-06-01T10:00:00.000",
        },
      })
      .where(eq(events.id, exception.id));
    assert.deepEqual(
      await resolve(),
      [],
      "moved-out exception still suppresses its original slot",
    );
    assert.deepEqual(
      await reminderEventsFor(`other-${randomUUID()}`, from, to),
      [],
      "membership scope remains enforced",
    );
  } finally {
    await db.delete(user).where(eq(user.id, userID));
  }
  console.log(
    "Server reminder DB projection and original occurrence resolution: OK",
  );
}

/** The signal comes while the first of two people is notified. This process stays a server that stops. */
async function finishesAPassAfterTheSignal() {
  const people = [0, 1].map(() => `reminder-stop-${randomUUID()}`);
  // Hid the calendar in the browser, where these pushes go.
  const hidden = `reminder-hidden-${randomUUID()}`;
  const savedPush = config.push, sendNotification = webpush.sendNotification;
  const savedCursor = await getDispatchCursor(CURSOR_NAME);
  const before = new Date("2026-07-01T07:29:00Z"), now = new Date("2026-07-01T07:31:00Z");
  const reached: string[] = [];
  try {
    for (const id of [hidden, ...people]) {
      await db.insert(user).values({ id, name: id, email: `${id}@example.test` });
      const calendar = await createCalendar({ creatorID: id, name: "Home", color: "red" });
      const [event] = await db.insert(events).values({
        id: randomUUID(), creatorID: id, organizer: id, originCalendarID: calendar.id, title: "Due", color: "red", isAllDay: false,
        start: new Date("2026-07-01T08:00:00Z"), end: new Date("2026-07-01T09:00:00Z"),
      }).returning();
      await db.insert(calendarEvents).values({ eventID: event.id, calendarID: calendar.id });
      await setEventReminder(id, event.id, { minutesBefore: 30, allDay: null });
      await db.insert(pushSubscriptions).values({ userID: id, endpoint: `https://push.example.test/${id}`, p256dh: "key", auth: "auth" });
    }
    await saveUserSettings(hidden, { hiddenPartsWeb: ["calendar"] });
    await saveUserSettings(people[1]!, { hiddenPartsPhone: ["calendar"], hiddenPartsWeb: ["tasks"] });
    await setDispatchCursor(CURSOR_NAME, before);
    const keys = webpush.generateVAPIDKeys();
    config.push = { vapidPublicKey: keys.publicKey, vapidPrivateKey: keys.privateKey, vapidSubject: "mailto:test@example.test" };
    webpush.sendNotification = async ({ endpoint }) => {
      reached.push(endpoint);
      if (reached.length === 1) stopHere();
      return { statusCode: 201, body: "", headers: {} };
    };
    const pass = nonOverlapping(async () => { await dispatchDueReminders(now); }, () => {});
    assert.equal(await pass(), "completed");
    // One cursor covers everybody, so half a pass would notify the first person again.
    assert.deepEqual(reached.sort(), people.map(id => `https://push.example.test/${id}`).sort(), "everybody who shows the calendar in the browser is reached once");
    assert.deepEqual(await getDispatchCursor(CURSOR_NAME), now, "the next server goes on after this window");
    assert.equal(await pass(), "skipped", "no pass begins after the signal");
  } finally {
    webpush.sendNotification = sendNotification;
    config.push = savedPush;
    for (const id of [hidden, ...people]) await db.delete(user).where(eq(user.id, id));
    if (savedCursor) await setDispatchCursor(CURSOR_NAME, savedCursor);
    else await db.delete(dispatchCursors).where(eq(dispatchCursors.name, CURSOR_NAME));
  }
  console.log("A reminder pass that has begun is finished after the signal: OK");
}
main().then(finishesAPassAfterTheSignal).finally(() => db.$client.end());
