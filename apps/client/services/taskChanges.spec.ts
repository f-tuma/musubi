import { beforeEach, expect, it, vi } from "vitest";
import { TaskSchema, type Task, type TaskUpdate } from "@musubi/types";
import { changesServer, held, lostAfter, lostBefore, refuse } from "@/test/changesServer";

const h = vi.hoisted(() => ({ fetch: vi.fn(), toast: vi.fn() }));
vi.mock("@/contexts/ServerContext", () => ({ useServer: () => ({ apiUrl: "https://home.test", authClient: { $fetch: h.fetch } }) }));
vi.mock("@/components/ui/Toast", () => ({ showToast: h.toast }));
vi.mock("@/lib/signOut", () => ({ notifySessionExpired: vi.fn() }));
vi.mock("@/services/federation", () => ({ setHomeRequester: vi.fn(), remoteForCalendar: () => null }));
vi.mock("@/services/notifications", () => ({ setReminderWriter: vi.fn() }));
vi.mock("@/services/tasksCache", () => ({ cacheDeleteTasks: vi.fn(), cacheGetTasks: () => null, cacheSetTasks: vi.fn() }));
vi.mock("@/store/useCalendarsStore", () => ({ useCalendarsStore: { getState: () => ({ calendars: [{ id: "22222222-2222-4222-8222-222222222222" }] }), subscribe: () => () => {} } }));
vi.mock("@/store/useEventsStore", () => ({ getEventLifecycle: () => 0, useEventsStore: { subscribe: () => () => {} } }));

const { useApi } = await import("./api");
const { endChanges, noteServerTime, resumeChanges, setChangeOwner } = await import("./changes");
const { addTask, changeTask, removeTask, taskChanges, updateTask } = await import("./taskChanges");
const { refreshTasks, resetTaskCollection, startTaskCollectionSync, taskCollectionScope } = await import("./taskCollection");
const { useTasksStore } = await import("@/store/useTasksStore");

const calendarID = "22222222-2222-4222-8222-222222222222";
const saved = TaskSchema.parse({ calendarID, creatorID: "me", id: "11111111-1111-4111-8111-111111111111", revision: 1, title: "Saved" });
const server = changesServer("task");
const api = { ...useApi(), getTasks: async () => [...server.rows.values()].map((row) => TaskSchema.parse(row)), syncProviderCalendars: async () => undefined } as unknown as ReturnType<typeof useApi>;
const scope = taskCollectionScope("https://home.test", "me")!;
const context = { api, scope };
const shown = () => taskChanges.apply(useTasksStore.getState().tasks);
const titles = () => shown().map((task) => task.title).sort();
const failed = () => taskChanges.failed(taskChanges.store.getState().state);
const waiting = () => taskChanges.waiting(taskChanges.store.getState().state).length;
const outcome = (promise: Promise<unknown>) => promise.then(() => "saved", (error: Error) => error.message);
const edit = (patch: Partial<Task>, seen = saved) => updateTask(seen, { ...seen, ...patch } as TaskUpdate, context);
/** The editor may close: the change is on the phone and waits. */
const stored = async (promise: Promise<Task>) => taskChanges.isWaitingFor((await promise).id)
  && h.toast.mock.calls.at(-1)?.[0].message === "This task is stored on this phone and is sent when the server can be reached.";
const idle = () => vi.waitFor(() => expect(taskChanges.store.getState().state.ops.filter((op) => ["queued", "sending"].includes(op.state))).toEqual([]));

beforeEach(async () => {
  setChangeOwner({ email: "me@example.test", id: "me@home", userId: "me" }); endChanges(); noteServerTime(new Date());
  server.reset(); resetTaskCollection(); vi.clearAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  h.fetch.mockImplementation(server.fetch);
  server.rows.set(saved.id, JSON.parse(JSON.stringify(saved)));
  startTaskCollectionSync(scope, api);
  await vi.waitFor(() => expect(useTasksStore.getState()).toMatchObject({ refreshing: false, status: "ready" }));
});

it("saves two quick taps on one task without a conflict", async () => {
  const gate = held();
  server.next = [gate.fault];
  const done = outcome(changeTask(saved, { status: "completed" }, context));
  const priority = outcome(changeTask(saved, { priority: 1 }, context));
  const reopened = outcome(changeTask(shown()[0], { status: "needs-action" }, context));
  expect(shown()[0]).toMatchObject({ percentComplete: 0, priority: 1, status: "needs-action" });
  gate.release();
  expect(await Promise.all([done, priority, reopened])).toEqual(["saved", "saved", "saved"]);
  expect(server.rows.get(saved.id)).toMatchObject({ priority: 1, status: "needs-action" });
  expect(new Set(server.seen.map(({ key }) => key)).size).toBe(server.seen.length);
  expect(failed()).toEqual([]);
});

it.each([true, false])("saves a status once when its answer was lost (server remembers keys: %s)", async (remembersKeys) => {
  server.remembersKeys = remembersKeys;
  server.next = [lostAfter];
  expect(await outcome(changeTask(saved, { status: "completed" }, context))).toBe("saved");
  expect([server.writes, server.seen.length, new Set(server.seen.map(({ key }) => key)).size, failed()]).toEqual([1, 2, 1, []]);
});

it.each([true, false])("creates one task and takes a tap on it before it is saved (server remembers keys: %s)", async (remembersKeys) => {
  server.remembersKeys = remembersKeys;
  const gate = held();
  server.next = [gate.fault, lostAfter];
  const task = { ...saved, id: "33333333-3333-4333-8333-333333333333", title: "New" };
  const created = outcome(addTask(task, "me", context));
  const tapped = outcome(changeTask(shown().find(({ title }) => title === "New")!, { status: "completed" }, context));
  expect(titles()).toEqual(["New", "Saved"]);
  gate.release();
  expect(await Promise.all([created, tapped])).toEqual(["saved", "saved"]);
  expect([server.rows.size, server.rows.get(task.id)]).toEqual([2, expect.objectContaining({ status: "completed", title: "New" })]);
  expect(titles()).toEqual(["New", "Saved"]);
});

it.each([true, false])("deletes once when the answer was lost, and a refresh meanwhile does not show it (server remembers keys: %s)", async (remembersKeys) => {
  server.remembersKeys = remembersKeys;
  const gate = held();
  server.next = [gate.fault, lostAfter];
  await removeTask(saved, context);
  await refreshTasks(scope, api);
  expect([titles(), useTasksStore.getState().tasks]).toEqual([[], [expect.objectContaining({ id: saved.id })]]);
  gate.release();
  await idle();
  expect([titles(), failed(), server.writes, useTasksStore.getState().tasks]).toEqual([[], [], 1, []]);
});

it("keeps a tap that conflicts with somebody else's in the list, and shows what is saved", async () => {
  server.change(saved.id, { priority: 9 });
  expect(await outcome(changeTask(saved, { priority: 1 }, context))).toBe("Also changed elsewhere.");
  expect([shown()[0].priority, failed()[0].op]).toEqual([9, expect.objectContaining({ patch: { priority: 1 }, state: "conflict" })]);
  taskChanges.insist(failed()[0].op);
  await idle();
  expect([server.rows.get(saved.id)!.priority, failed()]).toEqual([1, []]);
});

it("reads a task again that an older server calls changed without saying to what", async () => {
  server.next = [() => { server.change(saved.id, { priority: 9 }); return refuse(409, { code: "task-source-changed", localCommitted: false })(); }];
  expect(await outcome(changeTask(saved, { priority: 1 }, context))).toBe("Also changed elsewhere.");
  expect([shown()[0].priority, failed()[0].op.state, server.seen.length]).toEqual([9, "conflict", 1]);
});

it("reads the task again when its key was used for another body", async () => {
  server.next = [() => { server.change(saved.id, { title: "Mine" }); return refuse(409, { code: "task-mutation-duplicate", localCommitted: false })(); }];
  expect(await outcome(edit({ title: "Mine" }))).toBe("saved");
  expect([server.seen.length, failed()]).toEqual([1, []]);
});

it("keeps a refused edit for its editor and saves the corrected one", async () => {
  server.next = [refuse(422, { message: "The title is too long." })];
  expect(await outcome(edit({ title: "Too long" }))).toContain("The title is too long.");
  expect([titles(), failed()]).toEqual([["Saved"], []]);
  expect(await outcome(edit({ title: "Short" }))).toBe("saved");
  expect(titles()).toEqual(["Short"]);
});

it("does not put back what was read under an authorization that ended", async () => {
  const seen = { ...saved, providerReadRetiredGeneration: 1 };
  expect(await outcome(edit({ title: "Mine" }, seen))).toBe("This task changed elsewhere. Open it again to change it.");
  expect(server.seen).toEqual([]);
});

it("waits for the server, sends the change once when it is back, and never for another account", async () => {
  server.next = [lostBefore, lostBefore];
  expect(await stored(edit({ title: "Mine" }))).toBe(true);
  expect([titles(), waiting()]).toEqual([["Mine"], 1]);
  resumeChanges(); resumeChanges();
  await idle();
  expect([server.writes, server.seen.length, waiting()]).toEqual([1, 3, 0]);

  server.next = [lostBefore, lostBefore];
  await outcome(edit({ title: "Private" }, shown()[0]));
  setChangeOwner({ email: "other@example.test", id: "other@home", userId: "other" });
  resumeChanges();
  await new Promise((resolve) => setTimeout(resolve));
  expect([server.writes, titles()]).toEqual([1, ["Mine"]]);
});

it("takes a task that is gone already for deleted, also when the list cannot be read", async () => {
  server.remove(saved.id);
  const list = vi.spyOn(api, "getTasks").mockRejectedValue(new TypeError("Network request failed"));
  await removeTask(saved, context);
  await idle();
  expect([titles(), useTasksStore.getState().tasks, failed()]).toEqual([[], [], []]);
  list.mockRestore();
});

it("does not take the person's own waiting edit for somebody else's when it is saved again", async () => {
  server.next = [lostAfter, lostBefore];
  expect(await stored(edit({ title: "Mine" }))).toBe(true);
  await refreshTasks(scope, api);
  expect(await outcome(edit({ title: "Mine" }))).toBe("saved");
  expect([server.writes, new Set(server.seen.map(({ key }) => key)).size, failed()]).toEqual([1, 1, []]);
});
