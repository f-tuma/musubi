import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CalendarSchema, editedEvent, EventSchema, type Event } from "@musubi/types";
import { changesServer, held, lostBefore, refuse } from "@/test/changesServer";
import { AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY } from "expo-secure-store";
import { disk, secure, wipePhone } from "@/test/phone";
import type { Reminder } from "./storedChanges";

const h = vi.hoisted(() => ({
  cache: { remove: vi.fn(async (_ids: string[]) => {}), upsert: vi.fn(async (_events: unknown[]) => {}) },
  fetch: vi.fn(), refresh: vi.fn(async () => {}), remind: vi.fn(), toast: vi.fn(),
}));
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
const content = () => JSON.parse(String(disk.sql(FILE, "SELECT content FROM change")[0].content));
/** What the server says the time is. */
let now: Date;
/** The reminder of each event as the server has it. */
let reminders: Map<string, Reminder>;
const tenMinutes = { allDay: null, minutesBefore: 10 };
const anHour = { allDay: null, minutesBefore: 60 };
/** The events that the phone cached; a process that was killed does not write to it. */
let cache: Map<string, Event>;

type App = Awaited<ReturnType<typeof start>>;
let app: App;

/** Starts the app anew on the same phone. `refresh` is its first contact with the server. */
async function start(account: typeof me | null = me, closedFor = CLOSED_MS) {
  vi.setSystemTime(Date.now() + closedFor);
  disk.closeAll();
  disk.beforeWrite(undefined);
  vi.resetModules();
  h.fetch.mockImplementation(server.fetch);
  h.cache.upsert.mockImplementation(async (events) => { for (const event of events as Event[]) cache.set(event.id, event); });
  h.cache.remove.mockImplementation(async (ids) => { for (const id of ids) cache.delete(id); });
  h.remind.mockImplementation(async ({ id }: Event, rule: Reminder) => { reminders.set(id, rule); });
  const { useApi } = await import("./api");
  const changes = await import("./changes");
  const events = await import("./eventChanges");
  const { useCalendarsStore } = await import("@/store/useCalendarsStore");
  const { useEventsStore } = await import("@/store/useEventsStore");
  const api = useApi();
  const store = () => useEventsStore.getState();
  api.getEvents = async (since) => ({ deletedIds: since ? deleted(since) : [], events: serverRows(), serverTime: now.toISOString() });
  const read = async () => {
    await store().loadEvents(serverRows(), { reconciled: true });
    changes.noteServerTime(now);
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

const tombstones = new Map<string, Date>();
const deleted = (since: Date) => [...tombstones].filter(([, at]) => at > since).map(([id]) => id);

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  // Every pause is the shortest one.
  vi.spyOn(Math, "random").mockReturnValue(0);
  wipePhone();
  vi.clearAllMocks(); vi.spyOn(console, "error").mockImplementation(() => {});
  server.reset(); tombstones.clear(); reminders = new Map();
  now = new Date("2026-08-01T08:00:00Z");
  cache = new Map([[saved.id, saved]]);
  server.rows.set(saved.id, JSON.parse(JSON.stringify(saved)));
  app = await start();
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
const table = Object.keys(killPoints).flatMap((point) => Object.keys(changesOf).map((change) =>
  ({ change: change as keyof typeof changesOf, point: point as keyof typeof killPoints })));

it.each(table)("sends a $change once when the app is killed $point", async ({ change, point }) => {
  const { after, make, shown } = changesOf[change];
  await killPoints[point](make);
  const lost = point === "before the write";
  const done = point === "after the change left the disk";
  expect(stored()).toEqual(lost || done ? [] : [{ count: 1, email: me.email, owner: me.id }]);
  const [first] = sent();
  // Nothing goes out, and nothing is shown, before it is on the disk.
  expect(first === undefined).toBe(lost);
  if (lost) expect(app.shown()).toEqual(["Saved"]);
  h.fetch.mockClear();

  app = await start();
  expect(app.shown()).toEqual(lost ? ["Saved"] : shown);
  expect(h.fetch).not.toHaveBeenCalled();
  await app.refresh();
  await app.idle();
  expect(app.shown()).toEqual(lost ? ["Saved"] : after);
  expect(server.writes).toBe(lost ? 0 : 1);
  expect(titles(serverRows())).toEqual(lost ? ["Saved"] : after);
  expect([stored(), app.failed()]).toEqual([[], []]);
  // The same key, the same person and, to the letter, the same body.
  expect(sent()).toEqual(lost || done ? [] : [first]);
});

it("repeats the request as it was, although the event looks different now", async () => {
  h.fetch.mockImplementation(never);
  void outcome(app.edit({ title: "Mine" }));
  await vi.waitFor(() => expect(h.fetch).toHaveBeenCalled());
  const [first] = sent();
  server.change(saved.id, { location: "Prague" });
  h.fetch.mockClear();
  app = await start();
  await app.refresh();
  await app.idle();
  expect(sent()[0]).toEqual(first);
  expect(server.rows.get(saved.id)).toMatchObject({ location: "Prague", title: "Mine" });
  expect([server.writes, app.failed()]).toEqual([1, []]);
});

it("keeps the order of a new event and its edits over a restart", async () => {
  h.fetch.mockImplementation(async () => lostBefore());
  expect(await outcome(app.add())).toBe("stored");
  expect(await outcome(app.edit({ title: "Newer" }, fresh))).toBe("stored");
  expect(await outcome(app.edit({ location: "Prague" }, fresh))).toBe("stored");
  expect(app.eventChanges.waiting(app.eventChanges.store.getState().state)).toEqual([fresh.id, fresh.id]);
  app = await start();
  expect(app.shown()).toEqual(["Newer", "Saved"]);
  await app.refresh();
  await app.idle();
  expect(server.seen[0]).toMatchObject({ method: "POST" });
  expect(server.seen.slice(1).every(({ method }) => method === "PATCH")).toBe(true);
  expect(server.rows.get(fresh.id)).toMatchObject({ location: "Prague", title: "Newer" });
  expect(server.seen.filter(({ method }) => method === "POST")).toHaveLength(1);
});

it("asks when the event changed elsewhere while the app was closed, and overwrites nothing", async () => {
  server.next = [lostBefore, lostBefore];
  await app.edit({ title: "Mine" });
  server.change(saved.id, { title: "Theirs" });
  app = await start();
  await app.refresh();
  await vi.waitFor(() => expect(app.failed()).toHaveLength(1));
  expect(app.failed()[0].op).toMatchObject({ patch: { title: "Mine" }, state: "conflict" });
  expect([server.rows.get(saved.id)!.title, server.writes, app.shown()]).toEqual(["Theirs", 0, ["Theirs"]]);
  // The question outlives the app too.
  app = await start();
  await app.refresh();
  expect(app.failed()).toHaveLength(1);
  app.eventChanges.insist(app.failed()[0].op);
  await app.idle();
  expect([server.rows.get(saved.id)!.title, server.writes, stored()]).toEqual(["Mine", 1, []]);
});

it("keeps what the server refused, with the reason, until the person decides", async () => {
  server.next = [refuse(422, { message: "The title is not allowed." })];
  await app.remove();
  await vi.waitFor(() => expect(app.failed()).toHaveLength(1));
  app = await start();
  await app.refresh();
  expect(app.failed()[0].op).toMatchObject({ patch: null, reason: expect.stringContaining("The title is not allowed."), state: "refused" });
  expect(server.seen).toHaveLength(1);
  app.eventChanges.dismiss(app.failed()[0].op);
  expect(stored()).toEqual([]);
});

/** Two requests without an answer; the next one rests for at least two seconds. */
async function editUnanswered(...answers: ReturnType<typeof refuse>[]) {
  server.next = answers.length ? answers : [lostBefore, lostBefore];
  await app.edit({ title: "Mine" });
  server.seen = [];
}

it("does not shorten the pause between two tries by a restart", async () => {
  await editUnanswered();
  for (const closedFor of [0, 100]) {
    app = await start(me, closedFor);
    await app.refresh();
    expect([server.seen, app.changes.unsavedChanges().count]).toEqual([[], 1]);
  }
  app = await start(me, CLOSED_MS);
  await app.refresh();
  await app.idle();
  expect(server.writes).toBe(1);
});

it.each([
  ["the person asked", () => app.changes.resumeChanges()],
  ["the network came back", () => app.changes.reconnectChanges()],
])("sends a resting change after a restart as soon as the server was read when %s meanwhile", async (_, sign) => {
  await editUnanswered();
  app = await start(me, 0);
  sign();
  expect(server.seen).toEqual([]);
  await app.refresh();
  await app.idle();
  expect(server.writes).toBe(1);
});

it("comes back when the server said, also after a restart, a lost network and a sign-in; only the person may ask earlier", async () => {
  await editUnanswered(refuse(503, { retryAfter: 120 }));
  expect(app.ops()[0]).toMatchObject({ attempts: 1, state: "unanswered" });
  app.changes.reconnectChanges();
  app.changes.setChangeOwner(null); app.changes.setChangeOwner(me);
  await app.refresh();
  app = await start(me, 1000);
  app.changes.reconnectChanges();
  await app.refresh();
  app.changes.reconnectChanges();
  app.changes.setChangeOwner(null); app.changes.setChangeOwner(me);
  await app.refresh();
  expect(server.seen).toEqual([]);
  app.changes.resumeChanges();
  await app.idle();
  expect(server.writes).toBe(1);
});

it("sends a resting change at once after a sign-in, once for each", async () => {
  await editUnanswered();
  await app.refresh();
  expect(server.seen).toEqual([]);
  app.changes.setChangeOwner(null);
  // Nobody is there to send it for, and that is no try.
  app.changes.reconnectChanges();
  expect(app.ops()[0].attempts).toBe(2);
  app.changes.setChangeOwner(me);
  server.next = [lostBefore];
  await app.refresh();
  await vi.waitFor(() => expect(app.ops()[0]).toMatchObject({ attempts: 3, state: "unanswered" }));
  await app.refresh();
  expect(server.seen).toHaveLength(1);
});

it("goes on at the next refresh when the disk did not let the changes go on at the first one", async () => {
  await editUnanswered();
  app = await start(me, 0);
  app.changes.resumeChanges();
  disk.beforeWrite(() => { throw new Error("disk I/O error"); });
  await app.refresh();
  expect(server.seen).toEqual([]);
  disk.beforeWrite(undefined);
  await app.refresh();
  await app.idle();
  expect(server.writes).toBe(1);
});

it("sends a resting change when the network is back", async () => {
  await editUnanswered();
  app.changes.reconnectChanges();
  await app.idle();
  expect(server.writes).toBe(1);
});

it("counts a request that was out when the network was lost as the first one without an answer", async () => {
  await editUnanswered();
  const { fault, release } = held();
  server.next = [async () => { await fault(lostBefore); return lostBefore(); }];
  vi.setSystemTime(Date.now() + CLOSED_MS);
  await app.refresh();
  await vi.waitFor(() => expect(server.seen).toHaveLength(1));
  app.changes.reconnectChanges();
  release();
  await vi.waitFor(() => expect(app.ops()[0].state).toBe("unanswered"));
  expect(app.ops()[0]).toMatchObject({ attempts: 3, failures: 1 });
});

it("sets no timer that is too long for the phone and would run at once", async () => {
  const timers = vi.spyOn(globalThis, "setTimeout");
  await editUnanswered(refuse(503, { retryAfter: 60 * DAY / 1000 }));
  const delays = timers.mock.calls.map(([, delay]) => delay ?? 0);
  timers.mockRestore();
  expect(Math.max(...delays)).toBe(2 ** 31 - 1);
});

it("never sends one person's changes as another's", async () => {
  server.next = [lostBefore, lostBefore];
  await app.edit({ title: "Mine" });
  server.seen = [];
  app = await start(other);
  await app.refresh();
  app.changes.resumeChanges();
  expect([app.shown(), server.seen, app.changes.unsavedChanges().count]).toEqual([["Saved"], [], 0]);
  expect(app.changes.keptChanges()).toEqual([{ count: 1, email: me.email, owner: me.id }]);
  // Theirs stand beside them, and go out on their own.
  await app.edit({ location: "Prague" });
  expect([server.seen.map(({ user }) => user), stored()]).toEqual([[other.userId], [{ count: 1, email: me.email, owner: me.id }]]);
  app = await start(me);
  await app.refresh();
  await app.idle();
  expect(server.rows.get(saved.id)).toMatchObject({ location: "Prague", title: "Mine" });
  expect(server.seen.at(-1)!.user).toBe(me.userId);
});

it("sends nothing after a start without anybody signed in", async () => {
  server.next = [lostBefore, lostBefore];
  await app.edit({ title: "Mine" });
  server.seen = [];
  app = await start(null);
  await app.refresh();
  app.changes.resumeChanges();
  expect([server.seen, app.changes.keptChanges().map(({ count }) => count)]).toEqual([[], [1]]);
  app.changes.discardKept(me.id);
  expect(stored()).toEqual([]);
});

const discards = async () => {
  app.changes.discardBlocked();
  expect(app.blocked()).toBeNull();
  expect(await outcome(app.edit({ title: "Again" }))).toBe("stored");
  expect(server.rows.get(saved.id)!.title).toBe("Again");
};
const NOT_IN_USE = "This phone cannot read its unsent changes, so nothing new was changed.";

it.each([["another", "another-installation"], ["no", null]])("does not send changes from a backup, whose phone has %s key", async (_, key) => {
  server.next = [lostBefore, lostBefore];
  await app.edit({ title: "Mine" });
  server.seen = [];
  const [name] = [...secure.values().keys()];
  if (key) secure.values().set(name, key); else secure.values().delete(name);
  app = await start();
  await app.refresh();
  expect([app.blocked(), app.shown(), server.seen]).toEqual(["backup", ["Saved"], []]);
  expect(app.changes.blockedChanges()).toEqual({ count: 1, emails: [me.email] });
  expect(await outcome(app.edit({ title: "Two" }))).toBe(NOT_IN_USE);
  // Nothing goes until the person says so.
  expect([stored().length, server.seen]).toEqual([1, []]);
  await discards();
});

it("takes over a file from a backup that holds no changes", async () => {
  await app.edit({ title: "Mine" });
  secure.values().clear();
  app = await start();
  expect(app.blocked()).toBeNull();
  expect(await outcome(app.edit({ title: "Two" }, { ...saved, title: "Mine", revision: 2 }))).toBe("stored");
  expect(secure.values().size).toBe(1);
});

it("waits while the phone is locked, and does not take the key for lost", async () => {
  server.next = [lostBefore, lostBefore];
  await app.edit({ title: "Mine" });
  server.seen = [];
  secure.lock();
  app = await start();
  await app.refresh();
  expect([app.blocked(), server.seen]).toEqual(["unavailable", []]);
  expect(await outcome(app.edit({ title: "Two" }))).toBe(NOT_IN_USE);
  secure.lock(false);
  expect(app.changes.resumeChanges()).toBe(true);
  // Found, but not compared with the server yet.
  expect([app.blocked(), app.shown(), server.seen]).toEqual([null, ["Mine"], []]);
  await app.refresh();
  await app.idle();
  expect(server.rows.get(saved.id)!.title).toBe("Mine");
});

it("says that the file is damaged and leaves it where it is", async () => {
  await app.edit({ title: "Mine" });
  disk.closeAll();
  disk.write(FILE, "not a database, but something that somebody may still want to look at".repeat(40));
  app = await start();
  await app.refresh();
  expect([app.blocked(), app.changes.blockedChanges(), disk.exists(FILE)]).toEqual(["unreadable", { count: null, emails: [] }, true]);
  expect(await outcome(app.add())).toBe(NOT_IN_USE);
  app.changes.discardBlocked();
  expect([app.blocked(), await outcome(app.add())]).toEqual([null, "stored"]);
});

it.each([
  ["is cut off", (text: string) => text.slice(0, -20)],
  ["has a state that is not known", (text: string) => text.replace(/"state":"(unanswered|queued|sending)"/, '"state":"later"')],
  ["has lost its item", (text: string) => JSON.stringify({ ...JSON.parse(text), item: undefined })],
  ["has lost what its first request was made from", (text: string) => JSON.stringify({ ...JSON.parse(text), asked: undefined })],
  ["has an item that is no event", (text: string) => text.replace(/"start":"[^"]*"/g, '"start":"some day"')],
])("keeps a stored change that %s, says so, and sends nothing", async (_, damage) => {
  server.next = [lostBefore, lostBefore];
  await app.edit({ title: "Mine" });
  server.seen = [];
  const text = JSON.stringify(content());
  const damaged = damage(text);
  expect(damaged).not.toBe(text);
  disk.sql(FILE, "UPDATE change SET content = ?", damaged);
  app = await start();
  await app.refresh();
  app.changes.resumeChanges();
  expect([app.blocked(), app.shown(), server.seen, stored().length]).toEqual(["unreadable", ["Saved"], [], 1]);
  // Signing out does not throw away what nobody was asked about.
  app.changes.endChanges();
  expect(stored()).toHaveLength(1);
  await discards();
});

it.each([
  ["has lost its key", "DELETE FROM installation"],
  ["has tables and no version", "PRAGMA user_version = 0"],
])("does not send from a file that %s", async (_, damage) => {
  server.next = [lostBefore, lostBefore];
  await app.edit({ title: "Mine" });
  server.seen = [];
  disk.sql(FILE, damage);
  app = await start();
  await app.refresh();
  expect([app.blocked(), server.seen, stored().length]).toEqual(["unreadable", [], 1]);
  await discards();
});

it("goes on without a restart when the file can be read again", async () => {
  server.next = [lostBefore, lostBefore];
  await app.edit({ title: "Mine" });
  disk.sql(FILE, "PRAGMA user_version = 2");
  app = await start();
  await app.refresh();
  expect(app.blocked()).toBe("newer");
  disk.sql(FILE, "PRAGMA user_version = 1");
  expect(app.changes.resumeChanges()).toBe(true);
  await app.refresh();
  await app.idle();
  expect(server.rows.get(saved.id)!.title).toBe("Mine");
});

it("keeps the key of the installation out of backups and off other phones", async () => {
  await app.edit({ title: "Mine" });
  const [name] = [...secure.values().keys()];
  expect(secure.optionsOf(name)).toEqual({ keychainAccessible: AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY });
});

it("counts no attempt and sends nothing before the server was read, also of a change made meanwhile", async () => {
  server.next = [refuse(422, { message: "No." })];
  await app.remove();
  await vi.waitFor(() => expect(app.failed()).toHaveLength(1));
  app = await start();
  server.seen = [];
  expect(await outcome(app.add())).toBe("stored");
  expect(server.seen).toEqual([]);
  app = await start();
  const attempts = () => app.ops().map((op) => op.attempts);
  const before = attempts();
  app.changes.resumeChanges();
  await new Promise((resolve) => setImmediate(resolve));
  expect([attempts(), server.seen]).toEqual([before, []]);
  await app.refresh();
  await app.idle();
  expect([server.writes, titles(serverRows())]).toEqual([1, ["New", "Saved"]]);
});

it("leaves changes of a newer version of the app alone", async () => {
  server.next = [lostBefore, lostBefore];
  await app.edit({ title: "Mine" });
  server.seen = [];
  disk.sql(FILE, "PRAGMA user_version = 2");
  app = await start();
  await app.refresh();
  expect([app.blocked(), server.seen]).toEqual(["newer", []]);
  // The update brings them back.
  disk.sql(FILE, "PRAGMA user_version = 1");
  app = await start();
  await app.refresh();
  await app.idle();
  expect(server.rows.get(saved.id)!.title).toBe("Mine");
});

it("refuses a change that the full disk does not take, and shows and sends nothing of it", async () => {
  server.next = [lostBefore, lostBefore];
  await app.edit({ title: "Mine" });
  server.seen = [];
  disk.fill();
  const long = "x".repeat(20_000);
  expect(await outcome(app.edit({ description: long }))).toBe("This phone could not store the change, so it was not made. Free some space and try again.");
  expect([app.shown(), server.seen, app.ops().length]).toEqual([["Mine"], [], 1]);
  expect(JSON.stringify(content())).not.toContain(long);
  disk.fill(false);
  await app.edit({ description: long });
  app.changes.resumeChanges();
  await app.idle();
  expect(server.rows.get(saved.id)).toMatchObject({ description: long, title: "Mine" });
});

it("writes nothing more under a change whose answer could not be stored, and repeats it after a restart", async () => {
  disk.beforeWrite((sql) => { if (sql.startsWith("DELETE FROM change")) throw new Error("disk I/O error"); });
  expect(await outcome(app.edit({ title: "Mine" }))).toBe("stored");
  expect([server.writes, stored().length]).toEqual([1, 1]);
  const [{ key }] = server.seen;
  app = await start();
  await app.refresh();
  await app.idle();
  expect([server.writes, server.seen.map((seen) => seen.key), stored()]).toEqual([1, [key, key], []]);
});

/** A new event whose first request went out `days` ago by the time of the server. */
async function oldCreate(days: number) {
  server.next = [(run) => { run(); return never(); }];
  void outcome(app.add());
  await vi.waitFor(() => expect(server.writes).toBe(1));
  now = new Date(now.getTime() + days * DAY);
  server.seen = [];
}

it("asks before a new event is made again that the server has forgotten", async () => {
  await oldCreate(31);
  server.rows.delete(fresh.id);
  app = await start();
  await app.refresh();
  await vi.waitFor(() => expect(app.failed()).toHaveLength(1));
  expect(app.failed()[0].op).toMatchObject({ reason: "The server does not have it.", state: "gone" });
  expect([server.seen, app.shown()]).toEqual([[], ["Saved"]]);
});

it("looks a new event up when it is not known how old its first request is", async () => {
  wipePhone();
  app = await start();
  server.next = [lostBefore];
  // The open editor says it, and still has the draft.
  expect(await outcome(app.add())).toBe("The server does not have it.");
  expect([server.writes, app.shown(), stored()]).toEqual([0, ["Saved"], []]);
});

it("says when the server still knows that the old new event was deleted", async () => {
  await oldCreate(31);
  server.rows.delete(fresh.id);
  tombstones.set(fresh.id, new Date(now.getTime() - 2 * DAY));
  app = await start();
  await app.refresh();
  await vi.waitFor(() => expect(app.failed()).toHaveLength(1));
  expect([app.failed()[0].op.reason, server.seen]).toEqual(["It was deleted on the server.", []]);
});

it("finds an old new event that the server has, and does not make it again", async () => {
  await oldCreate(31);
  app = await start();
  await app.refresh();
  await app.idle();
  expect([server.seen, server.writes, app.failed(), app.shown(), stored()]).toEqual([[], 1, [], ["New", "Saved"], []]);
});

it("counts the age of a change by the server, whatever the clock of the phone says", async () => {
  await oldCreate(1);
  vi.useFakeTimers({ now: new Date("2031-01-01"), toFake: ["Date"] });
  app = await start();
  await app.refresh();
  await app.idle();
  // Repeated, not looked up: a day is within what the server remembers.
  expect([server.seen.length, server.writes]).toEqual([1, 1]);
});

it("looks an old new event up also when the clock of the phone went back", async () => {
  await oldCreate(31);
  server.rows.delete(fresh.id);
  vi.useFakeTimers({ now: new Date("2020-01-01"), toFake: ["Date"] });
  app = await start();
  await app.refresh();
  await vi.waitFor(() => expect(app.failed()).toHaveLength(1));
  expect(server.seen).toEqual([]);
});

it("sends an old edit only against the revision it was made on", async () => {
  server.next = [lostBefore, lostBefore];
  await app.edit({ title: "Mine" });
  now = new Date(now.getTime() + 90 * DAY);
  server.remembersKeys = false;
  app = await start();
  await app.refresh();
  await app.idle();
  expect([server.rows.get(saved.id)!.title, server.writes, server.seen.at(-1)!.body.expectedRevision]).toEqual(["Mine", 1, 1]);
});

const changesWithReminder = {
  create: { id: fresh.id, make: () => app.add(fresh, tenMinutes) },
  edit: { id: saved.id, make: () => app.edit({ title: "Mine" }, saved, tenMinutes) },
};
const reminderKills = {
  ...killPoints,
  "before the reminder arrived": async (make: () => Promise<unknown>) => {
    h.remind.mockImplementation(never);
    void outcome(make());
    await vi.waitFor(() => expect(h.remind).toHaveBeenCalled());
  },
  "after the reminder arrived": async (make: () => Promise<unknown>) => {
    h.remind.mockImplementation(({ id }: Event, rule: Reminder) => { reminders.set(id, rule); return never(); });
    void outcome(make());
    await vi.waitFor(() => expect(h.remind).toHaveBeenCalled());
  },
};
it.each(Object.keys(reminderKills).flatMap((point) => Object.keys(changesWithReminder).map((change) =>
  ({ change: change as keyof typeof changesWithReminder, point: point as keyof typeof reminderKills }))),
)("sets the reminder of a $change when the app is killed $point", async ({ change, point }) => {
  const { id, make } = changesWithReminder[change];
  await reminderKills[point](make);
  const lost = point === "before the write";
  app = await start();
  await app.refresh();
  await app.idle();
  expect([...reminders]).toEqual(lost ? [] : [[id, tenMinutes]]);
  expect([server.writes, stored(), app.eventChanges.reminderOf(id)]).toEqual([lost ? 0 : 1, [], undefined]);
});

it("sets the reminder of a waiting event only when the event is saved, and says nothing about it", async () => {
  server.next = [lostBefore, lostBefore];
  expect(await outcome(app.add(fresh, tenMinutes))).toBe("stored");
  expect([h.remind.mock.calls, app.eventChanges.reminderOf(fresh.id)]).toEqual([[], tenMinutes]);
  h.toast.mockClear();
  app.changes.resumeChanges();
  await app.idle();
  expect(h.remind).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: fresh.id, revision: 1 }), tenMinutes);
  expect(h.toast).not.toHaveBeenCalled();
});

it("takes the reminder that was chosen last for an event that waits, also the one of its calendar", async () => {
  server.next = [lostBefore, lostBefore];
  await app.edit({ title: "Mine" }, saved, tenMinutes);
  // The title is what already waits, so only the reminder is new.
  await app.edit({ title: "Mine" }, saved, anHour);
  expect([app.ops().length, content().reminder]).toEqual([1, anHour]);
  await app.edit({ title: "Mine" }, saved, null);
  app = await start();
  expect(app.eventChanges.reminderOf(saved.id)).toBeNull();
  await app.refresh();
  await app.idle();
  expect([...reminders]).toEqual([[saved.id, null]]);
});

it("sets the newer reminder too when it is chosen while the older one is on its way", async () => {
  const gate = Promise.withResolvers<void>();
  h.remind.mockImplementationOnce(async ({ id }: Event, rule: Reminder) => { await gate.promise; reminders.set(id, rule); });
  const first = app.edit({ title: "Mine" }, saved, tenMinutes);
  await vi.waitFor(() => expect(h.remind).toHaveBeenCalledOnce());
  const second = app.edit({ title: "Mine" }, saved, anHour);
  gate.resolve();
  await Promise.all([first, second]);
  await app.idle();
  expect([reminders.get(saved.id), server.writes, stored()]).toEqual([anHour, 1, []]);
});

it("asks again for a reminder whose answer was lost, and does not save the event twice", async () => {
  h.remind.mockRejectedValueOnce(new TypeError("Network request failed"));
  await app.edit({ title: "Mine" }, saved, tenMinutes);
  await app.idle();
  expect([reminders.get(saved.id), server.writes, h.remind.mock.calls.length]).toEqual([tenMinutes, 1, 2]);
});

it("says that the server refused the reminder, and does not hold the saved event back", async () => {
  h.remind.mockRejectedValue(new Error("No."));
  expect(await outcome(app.edit({ title: "Mine" }, saved, tenMinutes))).toBe("stored");
  await app.idle();
  expect([server.writes, stored(), h.remind.mock.calls.length]).toEqual([1, [], 1]);
  expect(h.toast).toHaveBeenCalledExactlyOnceWith({ message: "Event saved, but the reminder could not be scheduled." });
});

it("sets no reminder for a change that is not saved, and makes the new copy with it", async () => {
  server.next = [lostBefore, lostBefore, () => { server.remove(saved.id); return refuse(404)(); }];
  await app.edit({ title: "Mine" }, saved, tenMinutes);
  app.changes.resumeChanges();
  await vi.waitFor(() => expect(app.failed()).toHaveLength(1));
  expect(h.remind).not.toHaveBeenCalled();
  const [failed] = app.failed();
  await app.recreate(failed);
  expect([...reminders.values()]).toEqual([tenMinutes]);
  expect(reminders.has(saved.id)).toBe(false);
  app.eventChanges.dismiss(failed.op);
  expect([app.eventChanges.reminderOf(saved.id), stored()]).toEqual([undefined, []]);
});

it("sets the reminder of an old new event that it finds on the server", async () => {
  server.next = [(run) => { run(); return never(); }];
  void outcome(app.add(fresh, tenMinutes));
  await vi.waitFor(() => expect(server.writes).toBe(1));
  now = new Date(now.getTime() + 31 * DAY);
  app = await start();
  await app.refresh();
  await app.idle();
  expect([[...reminders], server.writes]).toEqual([[[fresh.id, tenMinutes]], 1]);
});

it("takes neither the change nor its reminder when the disk is full", async () => {
  disk.beforeWrite(() => { throw new Error("database or disk is full"); });
  expect(await outcome(app.edit({ title: "Mine" }, saved, tenMinutes))).toContain("could not store the change");
  expect(app.eventChanges.reminderOf(saved.id)).toBeUndefined();
  disk.beforeWrite(undefined);
  await app.edit({ title: "Mine" });
  expect(h.remind).not.toHaveBeenCalled();
});

it("sets a reminder at once when nothing else of the event was changed", async () => {
  await app.edit({}, saved, tenMinutes);
  expect([[...reminders], server.seen]).toEqual([[[saved.id, tenMinutes]], []]);
});

it("takes a new event for older, never for younger, when the time of the server could not be stored", async () => {
  now = new Date(now.getTime() + 29.5 * DAY);
  disk.beforeWrite((sql) => { if (sql.includes("server_time")) throw new Error("disk I/O error"); });
  await app.refresh();
  // Stored with the time that the disk knows: older than it is.
  server.next = [(run) => { run(); return never(); }];
  void outcome(app.add());
  await vi.waitFor(() => expect(server.writes).toBe(1));
  server.rows.delete(fresh.id);
  server.seen = [];
  app = await start();
  await app.refresh();
  await vi.waitFor(() => expect(app.failed()).toHaveLength(1));
  // Looked up, not made again.
  expect([server.seen, app.failed()[0].op.state]).toEqual([[], "gone"]);
});

it("looks an old new event up also while the time of the server cannot be stored", async () => {
  await oldCreate(31);
  server.rows.delete(fresh.id);
  app = await start();
  disk.beforeWrite((sql) => { if (sql.includes("server_time")) throw new Error("disk I/O error"); });
  await app.refresh();
  await vi.waitFor(() => expect(app.failed()).toHaveLength(1));
  expect([server.seen, app.failed()[0].op.state]).toEqual([[], "gone"]);
});
