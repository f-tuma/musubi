import { beforeEach, expect, it, vi } from "vitest";
import { CLIENT_VERSION_HEADER, TaskSchema, type Task } from "@musubi/types";
import { changesServer, refuse } from "@/test/changesServer";
import { disk, wipePhone } from "@/test/phone";
import type { TaskChangeApi } from "./taskChanges";

type Cached = { lastSyncedAt: number | null; tasks: Task[] };
const h = vi.hoisted(() => ({ cache: { value: null as Cached | null }, fetch: vi.fn(), version: "" }));
vi.mock("@musubi/types", async (load) => ({ ...await load<typeof import("@musubi/types")>(), get PRODUCT_VERSION() { return h.version; } }));
vi.mock("@/contexts/ServerContext", () => ({ useServer: () => ({ apiUrl: "https://home.test", authClient: { $fetch: h.fetch } }) }));
vi.mock("@/components/ui/Toast", () => ({ showToast: vi.fn() }));
vi.mock("@/lib/signOut", () => ({ notifySessionExpired: vi.fn() }));
vi.mock("@/services/federation", () => ({ setHomeRequester: vi.fn(), remoteForCalendar: () => null }));
vi.mock("@/services/notifications", () => ({ setReminderWriter: vi.fn() }));
vi.mock("@/services/tasksCache", () => ({
  cacheDeleteTasks: () => { h.cache.value = null; }, cacheGetTasks: () => h.cache.value,
  cacheSetTasks: (_scope: string, tasks: Task[], lastSyncedAt: number | null) => { h.cache.value = { lastSyncedAt, tasks }; },
}));
vi.mock("@/store/useCalendarsStore", () => ({ useCalendarsStore: { getState: () => ({ calendars: [{ id: "22222222-2222-4222-8222-222222222222" }] }), subscribe: () => () => {} } }));
vi.mock("@/store/useEventsStore", () => ({ getEventLifecycle: () => 0, useEventsStore: { subscribe: () => () => {} } }));

const calendarID = "22222222-2222-4222-8222-222222222222";
const saved = TaskSchema.parse({ calendarID, creatorID: "me", id: "11111111-1111-4111-8111-111111111111", revision: 1, title: "Saved" });
const fresh = { ...saved, id: "33333333-3333-4333-8333-333333333333", title: "New" };
const server = changesServer("task");
const sent = () => h.fetch.mock.calls.flatMap(([url, { body, headers, method = "GET" } = {} as RequestInit]) => method === "GET" ? [] : [{ body, headers, method, url }]);
const outcome = (promise: Promise<unknown>) => promise.then(() => "stored", (error: Error) => error.message);
const stored = () => disk.exists("changes.db") ? disk.sql("changes.db", "SELECT kind, count(*) AS count FROM change GROUP BY kind") : [];
let stop = () => {};

/** Starts the app anew on the same phone; `list` answers its first read of the tasks. */
async function start(list = async () => [...server.rows.values()].map((row) => TaskSchema.parse(row))) {
  stop();
  vi.setSystemTime(Date.now() + 600_000);
  disk.closeAll();
  vi.resetModules();
  h.fetch.mockClear();
  h.fetch.mockImplementation(server.fetch);
  const { useApi } = await import("./api");
  const { noteServerTime, resumeChanges, setChangeOwner } = await import("./changes");
  const changes = await import("./taskChanges");
  const collection = await import("./taskCollection");
  const { useTasksStore } = await import("@/store/useTasksStore");
  const api = { ...useApi(), getTasks: list, syncProviderCalendars: async () => undefined } as unknown as TaskChangeApi;
  const scope = collection.taskCollectionScope("https://home.test", "me")!;
  const context = { api, scope };
  setChangeOwner({ email: "me@example.test", id: "me@home", userId: "me" });
  noteServerTime(new Date());
  const stops = [collection.startTaskCollectionSync(scope, api), changes.startTaskChanges(scope, () => api)];
  stop = () => stops.forEach((run) => run());
  const { taskChanges } = changes;
  const pending = () => taskChanges.store.getState().state.ops;
  return {
    add: () => changes.addTask(fresh, "me", context),
    finish: () => changes.changeTask(saved, { status: "completed" }, context),
    idle: () => vi.waitFor(() => expect(pending()).toEqual([])),
    list: () => vi.waitFor(() => expect(useTasksStore.getState()).toMatchObject({ refreshing: false, status: "ready" })),
    refresh: () => collection.refreshTasks(scope, api),
    remove: () => changes.removeTask(saved, context),
    resumeChanges, taskChanges, tasks: useTasksStore,
    shown: () => taskChanges.apply(useTasksStore.getState().tasks).map((task) => `${task.title}: ${task.status}`).sort(),
  };
}

let app: Awaited<ReturnType<typeof start>>;
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date", "performance"] });
  wipePhone();
  h.version = "1.0.0";
  vi.spyOn(console, "error").mockImplementation(() => {});
  server.reset();
  h.cache.value = null;
  server.rows.set(saved.id, JSON.parse(JSON.stringify(saved)));
  app = await start();
  await app.list();
});

const never = () => new Promise<never>(() => {});
const changesOf = {
  create: { after: ["New: needs-action", "Saved: needs-action"], make: () => app.add() },
  delete: { after: [], make: () => app.remove() },
  tap: { after: ["Saved: completed"], make: () => app.finish() },
};
const table = (["create", "delete", "tap"] as const).flatMap((change) => [true, false].map((arrived) => ({ arrived, change })));

it.each(table)("sends a $change once when the app was killed during its request (arrived: $arrived)", async ({ arrived, change }) => {
  const { after, make } = changesOf[change];
  server.next = [(run) => { if (arrived) run(); return never(); }];
  void outcome(make());
  await vi.waitFor(() => expect(sent()).toHaveLength(1));
  const [first] = sent();
  expect(stored()).toEqual([{ count: 1, kind: "task" }]);

  const answer = Promise.withResolvers<void>();
  app = await start(async () => { await answer.promise; return [...server.rows.values()].map((row) => TaskSchema.parse(row)); });
  app.resumeChanges();
  // Shown from the disk, and not sent before the server has said which tasks there are.
  expect([app.shown(), sent()]).toEqual([after, []]);
  answer.resolve();
  await app.idle();
  expect(sent()).toEqual([first]);
  expect([app.shown(), server.writes, stored()]).toEqual([after, 1, []]);
});

it("names the version that made the change, after an update of the app too", async () => {
  server.next = [never];
  void outcome(app.finish());
  await vi.waitFor(() => expect(sent()).toHaveLength(1));
  const [first] = sent();
  expect(first.headers).toMatchObject({ [CLIENT_VERSION_HEADER]: "1.0.0" });
  h.version = "2.0.0";
  app = await start();
  await app.idle();
  expect(sent()).toEqual([first]);
  expect([app.shown(), server.writes, stored()]).toEqual([["Saved: completed"], 1, []]);
});

const UNTURNED = "Musubi could not move this task's extra dates. Update Musubi to change this task. No changes were saved.";
it.each([
  ["the code for dates of an older version", { code: "task-dates-need-update", error: UNTURNED, localCommitted: false }, "The server did not accept this change. It was made in another version of Musubi."],
  ["another code", { code: "task-invalid", error: "A task cannot end before it starts.", localCommitted: false }, "A task cannot end before it starts."],
  // The words alone decide nothing.
  ["no code", { error: UNTURNED }, UNTURNED],
])("keeps a change of an older version that the server refuses with %s, until it is entered again", async (_what, answer, reason) => {
  server.next = [never];
  void outcome(app.finish());
  await vi.waitFor(() => expect(sent()).toHaveLength(1));
  h.version = "2.0.0";
  server.next = [refuse(400, answer)];
  const refused = () => app.taskChanges.failed(app.taskChanges.store.getState().state).map(({ op }) => [op.state, op.reason]);
  const listed = [["refused", reason]];
  app = await start();
  await vi.waitFor(() => expect(refused()).toEqual(listed));
  app.resumeChanges();
  await app.refresh();
  expect(sent()).toHaveLength(1);
  app = await start();
  await app.list();
  app.resumeChanges();
  expect([refused(), sent(), app.shown(), server.writes]).toEqual([listed, [], ["Saved: needs-action"], 0]);

  await app.finish();
  await app.idle();
  expect(sent().map(({ headers }) => headers)).toEqual([expect.objectContaining({ [CLIENT_VERSION_HEADER]: "2.0.0" })]);
  expect([app.shown(), server.writes, stored()]).toEqual([["Saved: completed"], 1, []]);
});

it("sends nothing after a start whose list of tasks could not be read, until it can", async () => {
  server.next = [never];
  void outcome(app.finish());
  await vi.waitFor(() => expect(sent()).toHaveLength(1));
  let offline = true;
  app = await start(async () => {
    if (offline) throw new TypeError("Network request failed");
    return [...server.rows.values()].map((row) => TaskSchema.parse(row));
  });
  await expect(app.refresh()).rejects.toThrow();
  expect([app.shown(), sent()]).toEqual([["Saved: completed"], []]);
  offline = false;
  await app.refresh();
  await app.idle();
  expect([server.writes, server.rows.get(saved.id)!.status]).toEqual([1, "completed"]);
});

it("does not take a cached list, or a refused read, for the word of the server", async () => {
  server.next = [never];
  void outcome(app.finish());
  await vi.waitFor(() => expect(sent()).toHaveLength(1));
  app = await start(never);
  app.tasks.setState({ lastSyncedAt: 5, refreshing: false, status: "cached" });
  app.tasks.setState({ status: "ready" });
  app.tasks.setState({ lastSyncedAt: null, status: "unauthorized" });
  await new Promise((resolve) => setImmediate(resolve));
  expect(sent()).toEqual([]);
  app.tasks.setState({ lastSyncedAt: 6, status: "ready" });
  await app.idle();
  expect(server.writes).toBe(1);
});
