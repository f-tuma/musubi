import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TaskSchema, type Task } from "@musubi/types";
import { changesServer } from "@/test/changesServer";
import { disk, wipePhone } from "@/test/phone";
import type { TaskChangeApi } from "./taskChanges";

const h = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock("@/contexts/ServerContext", () => ({ useServer: () => ({ apiUrl: "https://home.test", authClient: { $fetch: h.fetch } }) }));
vi.mock("@/components/ui/Toast", () => ({ showToast: vi.fn() }));
vi.mock("@/lib/signOut", () => ({ notifySessionExpired: vi.fn() }));
vi.mock("@/services/federation", () => ({ setHomeRequester: vi.fn(), remoteForCalendar: () => null }));
vi.mock("@/services/notifications", () => ({ setReminderWriter: vi.fn() }));
vi.mock("@/services/tasksCache", () => ({ cacheDeleteTasks: vi.fn(), cacheGetTasks: () => null, cacheSetTasks: vi.fn() }));

const COUNT = 200;
const calendarID = "22222222-2222-4222-8222-222222222222";
const tasks = Array.from({ length: COUNT }, (_, index) =>
  TaskSchema.parse({ calendarID, creatorID: "me", id: `11111111-1111-4111-8111-${String(index).padStart(12, "0")}`, revision: 1, title: `Task ${index}` }));
const server = changesServer("task");
const never = () => new Promise<never>(() => {});
const rows = () => [...server.rows.values()].map((row) => TaskSchema.parse(row));
const quiet = (promise: Promise<unknown>) => void promise.catch(() => {});

async function start() {
  disk.closeAll();
  vi.resetModules();
  const { useApi } = await import("./api");
  const { noteServerTime, setChangeOwner } = await import("./changes");
  const { startTaskChanges, taskChanges, updateTask } = await import("./taskChanges");
  const { refreshTasks, startTaskCollectionSync, taskCollectionScope } = await import("./taskCollection");
  const api = { ...useApi(), getTasks: async () => rows(), syncProviderCalendars: async () => undefined } as unknown as TaskChangeApi;
  const scope = taskCollectionScope("https://home.test", "me")!;
  setChangeOwner({ email: "me@example.test", id: "me@home", userId: "me" });
  noteServerTime(new Date());
  startTaskCollectionSync(scope, api);
  startTaskChanges(scope, () => api);
  return {
    edit: (task: Task, patch: Partial<Task>) => quiet(updateTask(task, { ...task, ...patch } as Task, { api, scope }, { keep: true })),
    ops: () => taskChanges.store.getState().state.ops,
    refresh: () => refreshTasks(scope, api),
  };
}

let app: Awaited<ReturnType<typeof start>>;
/** The rows written and deleted since the last look, and their bytes. */
let touched: { bytes: number; ids: string[] };
const look = () => { const seen = touched; touched = { bytes: 0, ids: [] }; return seen; };

/** All of the changes are on the phone, and none has been answered. */
beforeEach(async () => {
  // A clock that is set back meanwhile moves every change, by rights.
  vi.useFakeTimers({ toFake: ["Date", "performance"] });
  wipePhone();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.clearAllMocks();
  server.reset();
  for (const task of tasks) server.rows.set(task.id, JSON.parse(JSON.stringify(task)));
  h.fetch.mockImplementation(never);
  app = await start();
  await app.refresh();
  touched = { bytes: 0, ids: [] };
  disk.beforeWrite((sql, params) => {
    if (!sql.includes("change")) return;
    touched.ids.push(String(sql.startsWith("DELETE") ? params.at(-1) : params[2]));
    touched.bytes += params.reduce<number>((sum, value) => sum + (typeof value === "string" ? value.length : 0), 0);
  });
  for (const [index, task] of tasks.entries()) app.edit(task, { title: `Mine ${index}` });
  await vi.waitFor(() => expect(app.ops()).toHaveLength(COUNT));
});

afterEach(() => { vi.useRealTimers(); disk.beforeWrite(undefined); });

it("writes only the change that is new", () => {
  const { bytes, ids } = look();
  expect(ids).toHaveLength(COUNT);
  expect(new Set(ids).size).toBe(COUNT);
  expect(bytes / COUNT).toBeLessThan(4000);
  // Joins the change of that task, which was not sent yet.
  app.edit(tasks[7], { description: "More" });
  expect(look().ids).toEqual([app.ops()[7].id]);
  // Goes after the one that is on its way.
  app.edit(tasks[0], { description: "More" });
  expect(app.ops()).toHaveLength(COUNT + 1);
  expect(look().ids).toEqual([app.ops().at(-1)!.id]);
});

it("has four requests out after a start, and writes with each answer only what it changed", async () => {
  let out = 0;
  let most = 0;
  h.fetch.mockImplementation(async (url: string, init) => {
    out += 1;
    most = Math.max(most, out);
    try {
      await new Promise((resolve) => setImmediate(resolve));
      return await server.fetch(url, init);
    } finally {
      out -= 1;
    }
  });
  h.fetch.mockClear();
  app = await start();
  expect(app.ops()).toHaveLength(COUNT);
  look();
  await app.refresh();
  await vi.waitFor(() => expect(app.ops()).toEqual([]), { timeout: 20_000 });
  expect(most).toBe(4);
  expect(server.seen).toHaveLength(COUNT);
  expect(server.seen.map(({ body }) => body.patch.title)).toEqual(tasks.map((_, index) => `Mine ${index}`));
  expect(server.writes).toBe(COUNT);
  // Each is written before its request and deleted after the answer.
  const { ids } = look();
  expect(ids.length).toBeLessThanOrEqual(3 * COUNT);
}, 30_000);

it("keeps the order of the changes to one task among many over a restart", async () => {
  app.edit(tasks[0], { title: "Second" });
  app.edit(tasks[0], { title: "Third" });
  const order = app.ops().map(({ id }) => id);
  h.fetch.mockImplementation(server.fetch);
  app = await start();
  expect(app.ops().map(({ id }) => id)).toEqual(order);
  await app.refresh();
  await vi.waitFor(() => expect(app.ops()).toEqual([]), { timeout: 20_000 });
  const mine = server.seen.flatMap(({ body }) => String(body.patch.title).startsWith("Mine") && body.patch.title !== "Mine 0" ? [] : [body.patch.title]);
  expect([mine.at(0), mine.at(-1), server.rows.get(tasks[0].id)!.title]).toEqual(["Mine 0", "Third", "Third"]);
}, 30_000);
