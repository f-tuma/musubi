import { beforeAll, beforeEach, expect, it, vi } from "vitest";
import { EventMutationError, EventSchema, type Event } from "@musubi/types";
import { migrate } from "drizzle-orm/expo-sqlite/migrator";
import migrations from "@/drizzle/migrations";

vi.mock("expo-sqlite", async () => {
  const { sqlitePlatform } = await import("@/test/sqlitePlatform");
  const sqlite = sqlitePlatform();
  return {
    openDatabaseSync: () => ({ ...sqlite, withTransactionSync: (run: () => void) => run() }),
  };
});
vi.mock("@/hooks/useRefreshData", () => ({ refreshEventData: vi.fn(async () => {}) }));
vi.mock("@/services/notifications", () => ({
  cancelEventNotification: vi.fn(async () => {}),
  syncScheduledReminders: vi.fn(async () => {}),
}));

const { eventsTable } = await import("@/db/schema");
const { db } = await import("@/services/db");
const { cacheGetAllEvents, cacheReplaceAllEvents } = await import("@/services/eventsCache");
const { refreshEventData } = await import("@/hooks/useRefreshData");
const { syncScheduledReminders } = await import("@/services/notifications");
const { useCalendarsStore } = await import("./useCalendarsStore");
const { useEventsStore } = await import("./useEventsStore");
const { confirmedEvents } = await import("./unconfirmedEvents");

const saved = EventSchema.parse({
  id: "e", revision: 1, title: "Saved", description: null, location: null, recurrence: null, url: null,
  isAllDay: false, isCanceled: false, creatorID: "o", organizer: "o", color: "#7A8BA3",
  start: "2026-09-01T09:00:00Z", end: "2026-09-01T10:00:00Z", calendars: ["c"], originCalendarID: "c",
});
const created = { ...saved, id: "n", revision: undefined, title: "New" } as Event;
const store = () => useEventsStore.getState();
const titles = (events: Event[]) => events.map((event) => event.title).sort();
const onScreen = () => titles(store().events);
const confirmed = () => titles(confirmedEvents(store().events));
const onDisk = async () => titles(await cacheGetAllEvents());
/** What a refresh does at its end: the saved rows are loaded again. */
const refresh = async () => store().loadEvents(await cacheGetAllEvents(), { reconciled: true });

/** Starts a write whose answer the test gives. */
function write(kind: "create" | "edit", event: Event) {
  const server = Promise.withResolvers<Event>();
  const api = { createEvent: () => server.promise, updateEvent: () => server.promise } as never;
  const done = Promise.resolve(kind === "create" ? store().addEvent(event, api) : store().updateEvent(event, api))
    .then(() => "saved", (error: Error) => error.message);
  return {
    accept: (event: Event) => { server.resolve(event); return done; },
    refuse: (error: Error = new Error("refused")) => { server.reject(error); return done; },
  };
}

beforeAll(() => migrate(db, migrations));
beforeEach(async () => {
  store().resetEvents();
  useCalendarsStore.setState({ calendars: [{ id: "c" }, { id: "d" }] as never });
  await db.delete(eventsTable);
  await cacheReplaceAllEvents([saved]);
  store().loadEvents([saved]);
});

it("shows a new event at once and saves it when the server confirms it", async () => {
  const request = write("create", created);
  expect([onScreen(), confirmed(), await onDisk()]).toEqual([["New", "Saved"], ["Saved"], ["Saved"]]);
  await refresh();
  expect(onScreen()).toEqual(["New", "Saved"]);
  // That refresh did not know the event, so its receipt asks the server again.
  const confirmedRow = { ...created, revision: 1 };
  vi.mocked(refreshEventData).mockImplementationOnce(async () => {
    await cacheReplaceAllEvents([saved, confirmedRow]);
    await refresh();
  });
  expect(await request.accept(confirmedRow)).toBe("saved");
  expect([onScreen(), confirmed(), await onDisk()]).toEqual([["New", "Saved"], ["New", "Saved"], ["New", "Saved"]]);
});

it("shows an edit at once and saves it when the server confirms it", async () => {
  const request = write("edit", { ...saved, title: "Edited" });
  expect([onScreen(), confirmed(), await onDisk()]).toEqual([["Edited"], ["Saved"], ["Saved"]]);
  await refresh();
  expect([onScreen(), confirmed(), await onDisk()]).toEqual([["Edited"], ["Saved"], ["Saved"]]);
  await request.accept({ ...saved, title: "Edited", revision: 2 });
  expect([onScreen(), confirmed(), await onDisk()]).toEqual([["Edited"], ["Edited"], ["Edited"]]);
});

it.each([false, true])("takes a refused change back everywhere (refresh in between: %s)", async (between) => {
  const edit = write("edit", { ...saved, title: "Edited" });
  const create = write("create", created);
  if (between) await refresh();
  expect(await edit.refuse()).toBe("refused");
  expect(await create.refuse()).toBe("refused");
  expect([onScreen(), confirmed(), await onDisk()]).toEqual([["Saved"], ["Saved"], ["Saved"]]);
});

it("goes back to the saved row when two edits in a row are refused", async () => {
  const first = write("edit", { ...saved, title: "First" });
  const second = write("edit", { ...saved, title: "Second" });
  expect(confirmed()).toEqual(["Saved"]);
  await first.refuse();
  expect(onScreen()).toEqual(["Second"]);
  await second.refuse();
  expect([onScreen(), confirmed()]).toEqual([["Saved"], ["Saved"]]);
});

it("goes back to the row a refresh brought meanwhile", async () => {
  const request = write("edit", { ...saved, title: "Edited" });
  store().loadEvents([{ ...saved, location: "Room" }]);
  await request.refuse();
  expect(store().events).toEqual([{ ...saved, location: "Room" }]);
});

it("gives way to a newer row, a deletion and a lost calendar", async () => {
  write("edit", { ...saved, title: "Edited" });
  store().loadEvents([{ ...saved, title: "Newer", revision: 2 }]);
  expect(onScreen()).toEqual(["Newer"]);

  store().loadEvents([saved]);
  write("edit", { ...saved, title: "Edited" });
  store().loadEvents([]);
  expect(onScreen()).toEqual([]);

  const shared = { ...saved, calendars: ["c", "d"] };
  store().loadEvents([shared]);
  write("edit", { ...shared, title: "Edited" });
  store().loadEvents([saved]);
  expect(store().events).toEqual([saved]);

  write("create", { ...created, calendars: ["d"] });
  useCalendarsStore.setState({ calendars: [{ id: "c" }] as never });
  store().loadEvents([saved]);
  expect(onScreen()).toEqual(["Saved"]);
});

it("saves only the saved row when a calendar goes away during a change", async () => {
  const shared = { ...saved, calendars: ["c", "d"] };
  await cacheReplaceAllEvents([shared]);
  store().loadEvents([shared]);
  // One edit moves the event out of the calendar that is about to go.
  const edit = write("edit", { ...shared, title: "Edited", calendars: ["c"] });
  const create = write("create", { ...created, calendars: ["d"] });
  await store().localRemoveCalendarEvents("d");
  const left = [{ ...shared, calendars: ["c"] }];
  expect(store().events).toEqual(left);
  expect(await cacheGetAllEvents()).toMatchObject([{ title: "Saved", calendars: ["c"] }]);
  await edit.refuse();
  await create.refuse();
  expect(store().events).toEqual(left);
});

it("keeps a change the server saved without sending it back", async () => {
  const edit = write("edit", { ...saved, title: "Edited" });
  const create = write("create", created);
  for (const request of [edit, create]) await request.refuse(new EventMutationError("Saved locally", true));
  const both = ["Edited", "New"];
  expect([onScreen(), confirmed(), await onDisk()]).toEqual([both, both, both]);
});

it("tells the widget and the reminders about such a change", async () => {
  const requests = [write("edit", { ...saved, title: "Edited" }), write("create", created)];
  const widget = vi.fn();
  const stop = useEventsStore.subscribe(({ events }) => widget(titles(confirmedEvents(events))));
  vi.mocked(syncScheduledReminders).mockClear();
  for (const request of requests) await request.refuse(new EventMutationError("Saved locally", true));
  stop();
  expect(widget).toHaveBeenLastCalledWith(["Edited", "New"]);
  expect(vi.mocked(syncScheduledReminders).mock.calls.map(([, options]) => options)).toEqual([
    { onlyEventIDs: ["e"] }, { onlyEventIDs: ["n"] },
  ]);
});

it("is the same array while nothing is unanswered", () => {
  expect(confirmedEvents(store().events)).toBe(store().events);
});
