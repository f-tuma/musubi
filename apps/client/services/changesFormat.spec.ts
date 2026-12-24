import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CalendarSchema, editedEvent, EventSchema, TaskSchema, type Event, type Task } from "@musubi/types";
import { changesServer, refuse } from "@/test/changesServer";
import { disk, secure, wipePhone } from "@/test/phone";
import type { Step } from "./changesFormat";
import type { TaskChangeApi } from "./taskChanges";

const h = vi.hoisted(() => ({ fetch: vi.fn(), ids: 0, remind: vi.fn(async (_event: { id: string }, _rule: unknown) => {}), steps: null as null | readonly unknown[] }));
vi.mock("@/contexts/ServerContext", () => ({ useServer: () => ({ apiUrl: "https://home.test", authClient: { $fetch: h.fetch } }) }));
vi.mock("@/components/ui/Toast", () => ({ showToast: vi.fn() }));
vi.mock("@/hooks/useRefreshData", () => ({ refreshEventData: vi.fn(async () => {}) }));
vi.mock("@/lib/signOut", () => ({ notifySessionExpired: vi.fn() }));
vi.mock("@/services/federation", () => ({ setHomeRequester: vi.fn(), remoteForCalendar: () => null }));
vi.mock("@/services/notifications", () => ({ cancelEventNotification: vi.fn(async () => {}), setEventReminderRule: h.remind, setReminderWriter: vi.fn(), syncScheduledReminders: vi.fn(async () => {}) }));
vi.mock("@/services/eventsCache", () => ({ cacheDeleteEvents: vi.fn(async () => {}), cacheUpsertEvents: vi.fn(async () => {}) }));
vi.mock("@/services/tasksCache", () => ({ cacheDeleteTasks: vi.fn(), cacheGetTasks: () => null, cacheSetTasks: vi.fn() }));
// The same in every run, so that a sample is too.
vi.mock("@musubi/types", async (load) => ({ ...await load<typeof import("@musubi/types")>(), get PRODUCT_VERSION() { return "1.0.0"; } }));
vi.mock("uuidv7", () => ({ uuidv7: () => `01990000-0000-7000-8000-${String(++h.ids).padStart(12, "0")}` }));
vi.mock("./changesFormat", async (load) => {
  const real = await load<typeof import("./changesFormat")>();
  return { ...real, get STEPS() { return h.steps ?? real.STEPS; } };
});

const FILE = "changes.db";
const KEY = "musubi.changes.installation";
const SAMPLES = path.join(__dirname, "samples");
const samples = readdirSync(SAMPLES).map((name) => Number(/^changes-(\d+)\.sql$/.exec(name)![1])).sort((a, b) => a - b);

const uuid = (kind: number, number: number) => `0000000${kind}-0000-4000-8000-${String(number).padStart(12, "0")}`;
const calendar = CalendarSchema.parse({ id: uuid(0, 1), color: "red", creatorID: "me", members: [], name: "Home", role: "owner" });
const eventOf = (number: number, title: string) => EventSchema.parse({
  calendars: [calendar.id], color: "#7A8BA3", creatorID: "me", description: null, end: "2026-09-01T10:00:00Z", id: uuid(1, number),
  isAllDay: false, isCanceled: false, location: null, organizer: "me", originCalendarID: calendar.id, recurrence: null, revision: 1,
  start: "2026-09-01T09:00:00Z", title, url: null,
});
const taskOf = (number: number, title: string) =>
  TaskSchema.parse({ calendarID: calendar.id, creatorID: "me", id: uuid(2, number), revision: 1, title });
const names = ["conflict", "gone", "refused", "deleted", "twice", "lost", "behind"] as const;
const events = Object.fromEntries(names.map((name, index) => [name, eventOf(index + 1, name)])) as Record<(typeof names)[number], Event>;
const tasks = Object.fromEntries(names.map((name, index) => [name, taskOf(index + 1, name)])) as Record<(typeof names)[number], Task>;
const newEvent = { ...eventOf(8, "new"), revision: undefined };
const newTask = { ...taskOf(8, "new"), revision: undefined };

const me = { email: "me@example.test", id: "me@home", userId: "me" };
const eventServer = changesServer("event");
const taskServer = changesServer("task");
const never = () => new Promise<never>(() => {});
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const serverEvents = () => [...eventServer.rows.values()].map((row) => EventSchema.parse(row));
const serverTasks = () => [...taskServer.rows.values()].map((row) => TaskSchema.parse(row));

async function start() {
  disk.closeAll();
  vi.resetModules();
  const { useApi } = await import("./api");
  const changes = await import("./changes");
  const { addEvent, eventChanges, removeEvent, updateEvent } = await import("./eventChanges");
  const { addTask, removeTask, startTaskChanges, taskChanges, updateTask } = await import("./taskChanges");
  const { refreshTasks, startTaskCollectionSync, taskCollectionScope } = await import("./taskCollection");
  const { useCalendarsStore } = await import("@/store/useCalendarsStore");
  const { useEventsStore } = await import("@/store/useEventsStore");
  const base = useApi();
  const api = {
    ...base, getEvents: async () => ({ deletedIds: [], events: serverEvents(), serverTime: new Date().toISOString() }),
    getTasks: async () => serverTasks(), syncProviderCalendars: async () => undefined,
  } as unknown as typeof base & TaskChangeApi;
  const scope = taskCollectionScope("https://home.test", "me")!;
  const context = { api, scope };
  useCalendarsStore.setState({ calendars: [calendar] });
  changes.setChangeOwner(me);
  const ops = () => [...eventChanges.store.getState().state.ops, ...taskChanges.store.getState().state.ops];
  return {
    blocked: () => [eventChanges.store.getState().blocked, taskChanges.store.getState().blocked],
    changes, ops,
    event: {
      add: (reminder?: { allDay: null; minutesBefore: number }) => addEvent(newEvent, api, { reminder }),
      edit: (seen: Event, patch: Partial<Event>, options = {}) => updateEvent(editedEvent(seen, { ...seen, ...patch }), api, { keep: true, ...options }),
      remove: (seen: Event) => removeEvent(seen, api),
    },
    failed: () => [eventChanges, taskChanges].map((kind) => Object.fromEntries(kind.store.getState().state.ops
      .filter(({ state }) => ["conflict", "gone", "refused"].includes(state)).map((op) => [op.entity, op.state]))),
    async refresh() {
      await useEventsStore.getState().loadEvents(serverEvents(), { reconciled: true });
      changes.noteServerTime(new Date());
      eventChanges.ready(api);
      startTaskCollectionSync(scope, api);
      startTaskChanges(scope, () => api);
      await refreshTasks(scope, api);
    },
    states: () => ops().map(({ state }) => state),
    task: {
      add: () => addTask(newTask, "me", context),
      edit: (seen: Task, patch: Partial<Task>) => updateTask(seen, { ...seen, ...patch } as Task, context, { keep: true }),
      remove: (seen: Task) => removeTask(seen, context),
    },
  };
}
type App = Awaited<ReturnType<typeof start>>;

/** Time stands still, so that a sample says the same in every run; `vi.waitFor` would move it. */
async function eventually(check: () => void) {
  for (let turn = 0; ; turn += 1) {
    try { return check(); } catch (error) { if (turn === 2000) throw error; }
    await new Promise((resolve) => setImmediate(resolve));
  }
}
const quiet = (promise: Promise<unknown>) => promise.catch(() => {});
/**
 * Leaves on the disk, of both kinds, a change in every state that is stored. A
 * saved one is not: the store has the item before the change is let go.
 */
async function leaveChanges() {
  const app = await start();
  await app.refresh();
  for (const [server, kind, items] of [[eventServer, app.event, events], [taskServer, app.task, tasks]] as const) {
    const failed = app.states().length;
    // The same steps for both; each kind knows its own items.
    const edit = kind.edit as (seen: Event | Task, patch: object, options?: object) => Promise<unknown>;
    const remove = kind.remove as (seen: Event | Task) => Promise<unknown>;
    const ended = (count: number) => eventually(() => expect(app.states().slice(failed).filter((state) => !["sending", "queued"].includes(state))).toHaveLength(count));
    server.next = [refuse(400)];
    await quiet(edit(items.deleted, { title: "not taken" }));
    await ended(1);
    server.change(items.conflict.id, { title: "theirs" });
    await quiet(edit(items.conflict, { title: "mine" }));
    await ended(2);
    server.remove(items.gone.id);
    await quiet(edit(items.gone, { title: "mine" }));
    await ended(3);
    server.next = [refuse(400)];
    await quiet(edit(items.refused, { title: "too much" }));
    await ended(4);
    // The second is made on what the first one saved.
    server.next = [(run) => run(), never, never, never, refuse(503, { retryAfter: 600 })];
    await quiet(edit(items.twice, { title: "first" }));
    void quiet(edit(items.twice, { description: "second" }));
    void quiet(remove(items.deleted));
    void quiet(kind === app.event ? app.event.add({ allDay: null, minutesBefore: 10 }) : app.task.add());
    void quiet(edit(items.lost, { title: "unanswered" }));
    await eventually(() => expect(app.states()).toContain("unanswered"));
    void quiet(edit(items.behind, { title: "queued" }));
    await eventually(() => expect(app.states().slice(failed).sort())
      .toEqual(["conflict", "gone", "queued", "refused", "sending", "sending", "sending", "unanswered"]));
  }
}

/** The file as text: its form, its tables and its rows. */
function dump() {
  const value = (cell: unknown) => cell === null ? "NULL" : typeof cell === "number" ? String(cell) : `'${String(cell).replaceAll("'", "''")}'`;
  const tables = disk.sql(FILE, "SELECT name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY name");
  const rows = tables.flatMap(({ name }) => disk.sql(FILE, `SELECT * FROM ${name} ORDER BY ${name === "change" ? "kind, position" : "1"}`)
    .map((row) => `INSERT INTO ${name} VALUES (${Object.values(row).map(value).join(", ")});`));
  return [`PRAGMA user_version = ${version()};`, ...tables.map(({ sql }) => `${sql};`), ...rows, ""].join("\n");
}
const version = () => Number(disk.sql(FILE, "PRAGMA user_version")[0].user_version);

/** The phone of somebody who has that file. */
function place(sql: string) {
  wipePhone();
  disk.run(FILE, sql);
  secure.values().set(KEY, String(disk.sql(FILE, "SELECT key FROM installation")[0].key));
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "performance"] });
  vi.setSystemTime(new Date("2026-08-01T08:00:00Z"));
  vi.spyOn(Math, "random").mockReturnValue(0);
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.clearAllMocks();
  wipePhone();
  h.ids = 0; h.steps = null;
  eventServer.reset(); taskServer.reset();
  h.fetch.mockImplementation((url: string, init) => (url.includes("task") ? taskServer : eventServer).fetch(url, init));
  for (const event of Object.values(events)) eventServer.rows.set(event.id, plain(event) as never);
  for (const task of Object.values(tasks)) taskServer.rows.set(task.id, plain(task) as never);
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

/**
 * When this fails, the form has changed. A form that was released stays as its
 * sample says: add a step to `STEPS`, and this test records the next sample.
 */
it("stores the changes in the form of the newest sample", async () => {
  await leaveChanges();
  await expect(dump()).toMatchFileSnapshot(path.join(SAMPLES, `changes-${version()}.sql`));
});

it("has a sample of every form", async () => {
  await leaveChanges();
  expect(samples).toEqual(Array.from({ length: version() }, (_, index) => index + 1));
});

it.each(samples)("goes on with the changes of a file of form %i", async (form) => {
  const sample = readFileSync(path.join(SAMPLES, `changes-${form}.sql`), "utf8");
  place(sample);
  for (const [server, items] of [[eventServer, events], [taskServer, tasks]] as const) {
    server.change(items.conflict.id, { title: "theirs" });
    server.change(items.twice.id, { title: "first" });
    server.remove(items.gone.id);
  }
  vi.setSystemTime(Date.now() + 3_600_000);
  const app = await start();
  expect([app.blocked(), app.ops().length]).toEqual([[null, null], 16]);
  expect(app.changes.unsavedChanges()).toMatchObject({ count: 16 });
  await app.refresh();
  await eventually(() => expect(app.ops()).toHaveLength(6));
  const failed = (items: typeof events | typeof tasks) => ({ [items.conflict.id]: "conflict", [items.gone.id]: "gone", [items.refused.id]: "refused" });
  expect(app.failed()).toEqual([failed(events), failed(tasks)]);
  for (const [server, items, added] of [[eventServer, events, newEvent], [taskServer, tasks, newTask]] as const) {
    const titles = Object.fromEntries([...server.rows].map(([id, { title }]) => [id, title]));
    expect(titles).toEqual({
      [added.id]: "new", [items.behind.id]: "queued", [items.conflict.id]: "theirs",
      [items.lost.id]: "unanswered", [items.refused.id]: "refused", [items.twice.id]: "first",
    });
    expect(server.rows.get(items.twice.id)).toMatchObject({ description: "second" });
    // The same change to the server as before, not a new one.
    expect(server.seen).toHaveLength(5);
    for (const { key } of server.seen) expect(sample).toContain(key);
  }
  expect(h.remind.mock.calls.map(([event, rule]) => [event.id, rule])).toEqual([[newEvent.id, { allDay: null, minutesBefore: 10 }]]);
  expect(version()).toBe(samples.at(-1));
});

/** Made-up later forms: the first renames what the second needs. */
const renames: Step = (database) => database.execSync("ALTER TABLE change RENAME COLUMN email TO mail");
const says: Step = (database) => {
  for (const { id, mail } of database.getAllSync<{ id: string; mail: string }>("SELECT id, mail FROM change"))
    database.runSync("UPDATE change SET mail = ? WHERE id = ?", `${mail}!`, id);
  database.execSync("ALTER TABLE change RENAME COLUMN mail TO email");
};
const fails = (error: Error): Step => () => { throw error; };

async function openFile() {
  disk.closeAll();
  vi.resetModules();
  return import("./changesFile");
}
const older = async () => { await leaveChanges(); disk.closeAll(); return dump(); };

it("brings an older file up one form after the other, once", async () => {
  await older();
  h.steps = [renames, says];
  expect((await openFile()).waitingOwners()).toEqual([{ count: 16, email: "me@example.test!", owner: me.id }]);
  expect(version()).toBe(3);
  expect((await openFile()).waitingOwners()).toEqual([{ count: 16, email: "me@example.test!", owner: me.id }]);
});

it("runs only the steps that a file still needs", async () => {
  await older();
  h.steps = [renames];
  (await openFile()).fileProblem();
  expect(version()).toBe(2);
  h.steps = [fails(new Error("ran again")), says];
  expect((await openFile()).waitingOwners()).toEqual([{ count: 16, email: "me@example.test!", owner: me.id }]);
});

it("leaves the file as it was when the phone cannot bring it up now, and does it later", async () => {
  const before = await older();
  h.steps = [renames, says, fails(new Error("disk I/O error"))];
  let app = await start();
  expect(app.blocked()).toEqual(["unavailable", "unavailable"]);
  await expect(app.event.edit(events.behind, { title: "another" })).rejects.toThrow("cannot read its unsent changes");
  disk.closeAll();
  expect(dump()).toBe(before);
  h.steps = [renames, says];
  app = await start();
  expect([app.blocked(), app.ops().length]).toEqual([[null, null], 16]);
});

it("keeps what an older file says when it makes no sense, and lets the person decide", async () => {
  const before = await older();
  let nonsense = new Error();
  h.steps = [renames, () => { throw nonsense; }];
  const file = await openFile();
  nonsense = new (await import("./changesFormat")).UnreadableChanges("no such state");
  expect(file.fileProblem()).toEqual({ count: null, emails: [], problem: "unreadable" });
  disk.closeAll();
  expect(dump()).toBe(before);
});

it("touches nothing in the file of a newer app, and says so", async () => {
  await older();
  disk.run(FILE, "ALTER TABLE change RENAME COLUMN content TO body; PRAGMA user_version = 9;");
  const before = dump();
  const app = await start();
  expect(app.blocked()).toEqual(["newer", "newer"]);
  await expect(app.event.edit(events.behind, { title: "another" })).rejects.toThrow("cannot read its unsent changes");
  await app.refresh();
  disk.closeAll();
  expect(dump()).toBe(before);
  // The newer app finds all of it.
  disk.run(FILE, "ALTER TABLE change RENAME COLUMN body TO content; PRAGMA user_version = 1;");
  expect((await start()).ops()).toHaveLength(16);
});

it("goes on in the order of the changes, not of their keys", async () => {
  let app = await start();
  await app.refresh();
  eventServer.next = [never];
  // The phone's clock was set back between the two, so the later one has the lower key.
  h.ids = 900;
  void quiet(app.event.edit(events.behind, { title: "first" }));
  h.ids = 100;
  void quiet(app.event.edit(events.behind, { description: "second" }));
  const order = app.ops().map(({ id }) => id);
  expect(order[0] > order[1]).toBe(true);
  app = await start();
  expect(app.ops().map(({ id }) => id)).toEqual(order);
});

it("does not guess when two changes of one event say something else about it", async () => {
  const app = await start();
  await app.refresh();
  eventServer.next = [never];
  void quiet(app.event.edit(events.behind, { title: "first" }));
  void quiet(app.event.edit(events.behind, { description: "second" }));
  disk.closeAll();
  disk.run(FILE, `UPDATE change SET content = json_set(content, '$.item.title', 'another') WHERE id = (SELECT max(id) FROM change)`);
  const before = dump();
  expect((await start()).blocked()).toEqual(["unreadable", null]);
  disk.closeAll();
  expect(dump()).toBe(before);
});
