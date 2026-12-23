import { beforeEach, expect, it, vi } from "vitest";
import { EventSchema, type Event } from "@musubi/types";

const cache = vi.hoisted(() => ({
  cacheDeleteEvents: vi.fn(async () => {}),
  cacheGetAllEvents: vi.fn(async (): Promise<unknown[]> => []),
  cacheGetCalendars: vi.fn(async (): Promise<unknown[]> => []),
  cacheReplaceAllEvents: vi.fn(async (_events: unknown[]) => {}),
  cacheSetCalendars: vi.fn(async () => {}),
  cacheUpsertEvents: vi.fn(async () => {}),
  getLastSync: vi.fn(async () => null),
  setLastSync: vi.fn(async () => {}),
}));
const ownRules = vi.hoisted(() => ({ set: 0, store: vi.fn(async () => {}) }));
vi.mock("@/services/eventsCache", () => cache);
vi.mock("@/services/api", () => ({ useApi: vi.fn() }));
vi.mock("@/services/federation", () => ({
  syncFederatedAccounts: vi.fn(async () => ({ calendars: [], events: [], syncedServers: new Set() })),
}));
vi.mock("@/services/notifications", () => ({
  adoptLegacyReminderRules: vi.fn(async () => {}),
  beforeReadingRules: () => ownRules.set,
  cancelEventNotification: vi.fn(async () => {}),
  storeReminderRules: ownRules.store,
  syncScheduledReminders: vi.fn(async () => {}),
}));
vi.mock("@/services/settingsSync", () => ({ refreshSettingsDocument: vi.fn(async () => {}) }));
vi.mock("@/store/useSettingsStore", () => ({ useSettingsStore: { getState: () => ({}) } }));
vi.mock("@/store/useWidgetDataStore", () => ({
  widgetCalendarsLoaded: vi.fn(), widgetEventsFailed: vi.fn(), widgetEventsLoaded: vi.fn(),
}));

const ready = vi.hoisted(() => vi.fn());
const noteServerTime = vi.hoisted(() => vi.fn());
vi.mock("@/services/changes", () => ({ noteServerTime }));
vi.mock("@/services/eventChanges", () => ({ eventChanges: { ready } }));

const { refreshEventData } = await import("./useRefreshData");
const { useEventsStore } = await import("@/store/useEventsStore");

// The calendar of another server: its rows are the ones a home snapshot keeps.
const remote = { id: "r", provider: "musubi", serverUrl: "https://remote.test" };
const saved = EventSchema.parse({
  id: "e", revision: 1, title: "Saved", description: null, location: null, recurrence: null, url: null,
  isAllDay: false, isCanceled: false, creatorID: "o", organizer: "o", color: "#7A8BA3",
  start: "2026-09-01T09:00:00Z", end: "2026-09-01T10:00:00Z", calendars: ["r"], originCalendarID: "r",
});
const api = {
  getCalendars: async () => [remote],
  getEvents: async () => ({ events: [], deletedIds: [], serverTime: "2026-09-01T00:00:00Z" }),
  getReminders: async () => null,
  syncProviderCalendars: async () => {},
  // The server has not answered yet.
  createEvent: () => new Promise<Event>(() => {}),
  updateEvent: () => new Promise<Event>(() => {}),
} as never;

beforeEach(() => {
  noteServerTime.mockClear(); ready.mockClear();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  cache.cacheGetCalendars.mockResolvedValue([remote]);
});

it("writes only saved events when the cache cannot be read during a change", async () => {
  useEventsStore.getState().loadEvents([saved]);
  void useEventsStore.getState().updateEvent({ ...saved, title: "Unanswered edit" }, api);
  void useEventsStore.getState().addEvent({ ...saved, id: "n", revision: undefined, title: "Unanswered event" }, api);
  expect(useEventsStore.getState().events.map((event) => event.title).sort())
    .toEqual(["Unanswered edit", "Unanswered event"]);

  cache.cacheGetAllEvents.mockRejectedValueOnce(new Error("unreadable"));
  await refreshEventData(api, { full: true });

  expect(cache.cacheReplaceAllEvents).toHaveBeenCalledExactlyOnceWith([saved]);
});

it("sends what waited for the server once a refresh has reached it, and not after one that did not", async () => {
  await refreshEventData({ ...(api as object), getCalendars: async () => { throw new Error("Network request failed"); } } as never, { full: true }).catch(() => {});
  expect(ready.mock.calls).toEqual([]);
  await refreshEventData(api, { full: true });
  // The age of changes from before a restart is counted from this time.
  expect(noteServerTime).toHaveBeenCalledExactlyOnceWith("2026-09-01T00:00:00Z");
  expect(noteServerTime.mock.invocationCallOrder[0]).toBeLessThan(ready.mock.invocationCallOrder[0]);
  expect(ready).toHaveBeenCalledExactlyOnceWith(api);
});

it("counts a reminder set while the server is asked for its rules as newer than the answer", async () => {
  const rules = { calendars: {}, default: { allDay: null, minutesBefore: 10 }, events: {} };
  ownRules.set = 1;
  await refreshEventData({ ...(api as object), getReminders: async () => { ownRules.set = 2; return rules; } } as never, { full: true });
  expect(ownRules.store).toHaveBeenCalledExactlyOnceWith(rules, 1);
});
