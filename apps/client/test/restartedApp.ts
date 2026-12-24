import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CalendarSchema, editedEvent, EventSchema, type Event } from "@musubi/types";
import { changesServer, held, lostBefore, refuse } from "@/test/changesServer";
import { AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY } from "expo-secure-store";
import { disk, secure, wipePhone } from "@/test/phone";
import type { Reminder } from "@/services/storedChanges";

/**
 * The app on a phone that outlives it: `start` is a new process, and only the
 * files, the secure store and the server know what the one before it did.
 */
const h = vi.hoisted(() => ({
  cache: { remove: vi.fn(async (_ids: string[]) => {}), upsert: vi.fn(async (_events: unknown[]) => {}) },
  fetch: vi.fn(), refresh: vi.fn(async () => {}), remind: vi.fn(), toast: vi.fn(),
  /** The version of the app; a later one at the next `start` is an update. */
  version: "",
}));
vi.mock("@musubi/types", async (load) => ({ ...await load<typeof import("@musubi/types")>(), get PRODUCT_VERSION() { return h.version; } }));
vi.mock("@/contexts/ServerContext", () => ({ useServer: () => ({ apiUrl: "https://home.test", authClient: { $fetch: h.fetch } }) }));
vi.mock("@/components/ui/Toast", () => ({ showToast: h.toast }));
vi.mock("@/hooks/useRefreshData", () => ({ refreshEventData: h.refresh }));
vi.mock("@/lib/signOut", () => ({ notifySessionExpired: vi.fn() }));
vi.mock("@/services/federation", () => ({ setHomeRequester: vi.fn(), remoteForCalendar: () => null }));
vi.mock("@/services/notifications", () => ({ cancelEventNotification: vi.fn(async () => {}), setEventReminderRule: h.remind, setReminderWriter: vi.fn(), syncScheduledReminders: vi.fn(async () => {}) }));
vi.mock("@/services/eventsCache", () => ({ cacheDeleteEvents: h.cache.remove, cacheUpsertEvents: h.cache.upsert }));

const calendar = CalendarSchema.parse({ id: "00000000-0000-4000-8000-000000000001", color: "red", creatorID: "me", members: [], name: "Home", role: "owner" });
const saved = EventSchema.parse({
  calendars: [calendar.id], color: "#7A8BA3", creatorID: "me", description: null, end: "2026-09-01T10:00:00Z", id: "00000000-0000-4000-8000-000000000002",
  isAllDay: false, isCanceled: false, location: null, organizer: "me", originCalendarID: calendar.id, recurrence: null, revision: 1,
  start: "2026-09-01T09:00:00Z", title: "Saved", url: null,
});
const fresh = { ...saved, id: "00000000-0000-4000-8000-000000000003", revision: undefined, title: "New" } as Event;
const me = { email: "me@example.test", id: "me@home", userId: "me" };
const other = { email: "other@example.test", id: "other@home", userId: "other" };
const FILE = "changes.db";
const DAY = 86_400_000;
/** The app stays closed for longer than any pause between two tries. */
const CLOSED_MS = 600_000;
const never = () => new Promise<never>(() => {});
const server = changesServer("event");
const serverRows = () => [...server.rows.values()].map((row) => EventSchema.parse(row));
const titles = (events: Event[]) => events.map((event) => event.title).sort();
const outcome = (promise: Promise<unknown>) => promise.then(() => "stored", (error: Error) => error.message);
/** The writes that this process handed to the network, to the letter. */
const sent = () => h.fetch.mock.calls.flatMap(([url, { body, headers, method = "GET" } = {} as RequestInit]) => method === "GET" ? [] : [{ body, headers, method, url }]);
const stored = () => disk.exists(FILE) ? disk.sql(FILE, "SELECT owner, email, sum(waiting) AS count FROM change GROUP BY owner ORDER BY owner") : [];
const contents = () => disk.sql(FILE, "SELECT content FROM change ORDER BY position").map(({ content }) => JSON.parse(String(content)));
/** What the server says the time is. */
const clock = { now: new Date(0) };
/** The reminder of each event as the server has it. */
export let reminders: Map<string, Reminder>;
const tenMinutes = { allDay: null, minutesBefore: 10 };
const anHour = { allDay: null, minutesBefore: 60 };
/** The events that the phone cached; a process that was killed does not write to it. */
let cache: Map<string, Event>;

type App = Awaited<ReturnType<typeof opened>>;
export let app: App;

async function opened(account: typeof me | null, closedFor: number) {
  vi.setSystemTime(Date.now() + closedFor);
  disk.closeAll();
  disk.beforeWrite(undefined);
  vi.resetModules();
  h.fetch.mockImplementation(server.fetch);
  h.cache.upsert.mockImplementation(async (events) => { for (const event of events as Event[]) cache.set(event.id, event); });
  h.cache.remove.mockImplementation(async (ids) => { for (const id of ids) cache.delete(id); });
  h.remind.mockImplementation(async ({ id }: Event, rule: Reminder) => { reminders.set(id, rule); });
  const { useApi } = await import("@/services/api");
  const changes = await import("@/services/changes");
  const events = await import("@/services/eventChanges");
  const { useCalendarsStore } = await import("@/store/useCalendarsStore");
  const { useEventsStore } = await import("@/store/useEventsStore");
  const api = useApi();
  const store = () => useEventsStore.getState();
  api.getEvents = async (since) => ({ deletedIds: since ? deleted(since) : [], events: serverRows(), serverTime: clock.now.toISOString() });
  const read = async () => {
    await store().loadEvents(serverRows(), { reconciled: true });
    changes.noteServerTime(clock.now);
  };
  h.refresh.mockImplementation(read);
  useCalendarsStore.setState({ calendars: [calendar] });
  changes.setChangeOwner(account);
  store().loadEvents([...cache.values()]);
  const { eventChanges } = events;
  const ops = () => eventChanges.store.getState().state.ops;
  return {
    api, changes, eventChanges, ops,
    add: (event = fresh, reminder?: Reminder) => events.addEvent(event, api, { reminder }),
    blocked: () => eventChanges.store.getState().blocked,
    edit: (patch: Partial<Event>, seen = saved, reminder?: Reminder) => events.updateEvent(editedEvent(seen, { ...seen, ...patch }), api, { reminder }),
    failed: () => eventChanges.failed(eventChanges.store.getState().state),
    idle: () => vi.waitFor(() => expect(ops().filter((op) => ["queued", "sending", "unanswered"].includes(op.state))).toEqual([])),
    recreate: (failed: ReturnType<typeof eventChanges.failed>[number]) => events.recreateEvent(failed, api),
    refresh: async () => { await read(); eventChanges.ready(api); },
    remove: (event = saved) => events.removeEvent(event, api),
    shown: () => titles(events.shownEvents()),
  };
}

/** Starts the app anew on the same phone. `refresh` is its first contact with the server. */
async function start(account: typeof me | null = me, closedFor = CLOSED_MS) {
  app = await opened(account, closedFor);
}

const tombstones = new Map<string, Date>();
const deleted = (since: Date) => [...tombstones].filter(([, at]) => at > since).map(([id]) => id);

beforeEach(async () => {
  // Both clocks stand still: one that went on alone would tell of a clock that was set back, which moves every change.
  vi.useFakeTimers({ toFake: ["Date", "performance"] });
  // Every pause is the shortest one.
  vi.spyOn(Math, "random").mockReturnValue(0);
  wipePhone();
  h.version = "1.0.0";
  vi.clearAllMocks(); vi.spyOn(console, "error").mockImplementation(() => {});
  server.reset(); tombstones.clear(); reminders = new Map();
  clock.now = new Date("2026-08-01T08:00:00Z");
  cache = new Map([[saved.id, saved]]);
  server.rows.set(saved.id, JSON.parse(JSON.stringify(saved)));
  await start();
  await app.refresh();
});
afterEach(() => { vi.useRealTimers(); vi.spyOn(Math, "random").mockRestore(); disk.beforeWrite(undefined); });

const changesOf = {
  create: { after: ["New", "Saved"], make: () => app.add(), shown: ["New", "Saved"] },
  delete: { after: [], make: () => app.remove(), shown: [] },
  edit: { after: ["Mine"], make: () => app.edit({ title: "Mine" }), shown: ["Mine"] },
};
/** Each stops the process at one point, and waits until it got there. */
const killPoints = {
  "before the write": async (make: () => Promise<unknown>) => {
    const reached = vi.fn((_sql: string) => { throw new Error("killed"); });
    disk.beforeWrite(reached);
    void outcome(make());
    await vi.waitFor(() => expect(reached).toHaveBeenCalled());
  },
  "after the write, before the request": async (make: () => Promise<unknown>) => {
    h.fetch.mockImplementation(never);
    void outcome(make());
    await vi.waitFor(() => expect(h.fetch).toHaveBeenCalledTimes(1));
  },
  "after the request, before the answer": async (make: () => Promise<unknown>) => {
    server.next = [(run) => { run(); return never(); }];
    void outcome(make());
    await vi.waitFor(() => expect(server.writes).toBe(1));
  },
  "after the answer, before it is in the cache": async (make: () => Promise<unknown>) => {
    h.cache.upsert.mockImplementation(never); h.cache.remove.mockImplementation(never);
    const before = h.cache.upsert.mock.calls.length + h.cache.remove.mock.calls.length;
    void outcome(make());
    await vi.waitFor(() => expect(h.cache.upsert.mock.calls.length + h.cache.remove.mock.calls.length).toBeGreaterThan(before));
  },
  "after the cache, before the change leaves the disk": async (make: () => Promise<unknown>) => {
    const reached = vi.fn();
    disk.beforeWrite((sql) => { if (sql.startsWith("DELETE FROM change")) { reached(); throw new Error("killed"); } });
    void outcome(make());
    await vi.waitFor(() => expect(reached).toHaveBeenCalled());
  },
  "after the change left the disk": async (make: () => Promise<unknown>) => {
    await make();
    await app.idle();
  },
};

export { CLOSED_MS, DAY, FILE, anHour, calendar, changesOf, clock, contents, deleted, fresh, h, killPoints, me, never, other, outcome, saved, sent, server, serverRows, start, stored, tenMinutes, titles, tombstones };
