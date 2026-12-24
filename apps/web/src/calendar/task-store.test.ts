import { QueryClient } from "@tanstack/react-query";
import { act } from "@testing-library/react";
import { SESSION_USER_CHANGED_CODE, TaskMutationError, TaskSchema, type Task, type TaskUpdate } from "@musubi/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "~/api/http";
import { getServerOrigin, queryKeys } from "~/api/query-keys";
import { createTask, getTask, patchTask, removeTask } from "~/api/resources";
import { getTaskStore, stopTaskStore, type TaskStore } from "./task-store";

vi.mock("~/api/user-check", () => ({ serverChecksUser: () => true }));
vi.mock("~/auth/session-owner", () => ({ checkSessionOwner: async () => true, isSessionOwner: () => true }));
vi.mock("~/api/resources", () => ({ createTask: vi.fn(), getTask: vi.fn(), patchTask: vi.fn(), removeTask: vi.fn() }));

const USER = "user";
const listKey = queryKeys.tasks(getServerOrigin(), USER);
const saved = TaskSchema.parse({
  calendarID: "home", creatorID: USER, due: "2026-09-14T09:00:00Z", id: "b", recurrence: "FREQ=WEEKLY", revision: 1, title: "Review",
});
const fresh = { calendarID: "home", id: "a", isAllDay: false, percentComplete: 0, priority: 0, status: "needs-action", title: "Prepare" } as const;

type Call = { args: unknown[]; name: string; reject: (cause: unknown) => void; resolve: (value: unknown) => void };
let calls: Call[];
let client: QueryClient;
let store: TaskStore;

const cached = () => client.getQueryData<{ tasks: Task[] }>(listKey)!.tasks;
const seen = () => store.overlay(cached(), store.getSnapshot());
const failed = () => store.failed(store.getSnapshot());
const change = (patch: Partial<TaskUpdate>, from = saved) => store.update(from, { ...from, ...patch });
const settle = () => act(async () => { for (let turn = 0; turn < 10; turn++) await Promise.resolve(); });
const sent = (index: number) => calls[index]!.args[1] as { expectedProviderReadRetiredGeneration: number; expectedRevision: number; patch: object };
const lost = new TypeError("Failed to fetch");
const changed = (current?: Task | null) =>
  new TaskMutationError({ code: "task-source-changed", current, error: "This task changed.", localCommitted: false }, 409);
const read = (tasks: Task[]) => act(async () => void await client.fetchQuery({ queryFn: () => ({ tasks }), queryKey: listKey }));

async function answer(index: number, value: unknown) {
  calls[index]!.resolve(value);
  await settle();
}
async function refuse(index: number, cause: unknown) {
  calls[index]!.reject(cause);
  await settle();
}
/** No answer until the change waits for a sign of the server. Returns the number of requests. */
async function loseAll() {
  for (let index = 0; index < calls.length; index++) await refuse(index, lost);
  return calls.length;
}
function seed(tasks: Task[]) {
  client.setQueryData(listKey, { tasks });
}

beforeEach(() => {
  calls = [];
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  seed([saved]);
  for (const [name, write] of Object.entries({ createTask, patchTask, removeTask })) {
    vi.mocked(write).mockReset().mockImplementation((...args: unknown[]) => new Promise<never>((resolve, reject) => {
      calls.push({ args, name, reject, resolve: resolve as (value: unknown) => void });
    }));
  }
  vi.mocked(getTask).mockReset().mockRejectedValue(lost);
  store = getTaskStore(client, USER);
});
afterEach(() => {
  stopTaskStore(client);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("an edit", () => {
  it("is seen at once, sends only what changed, and leaves the cache to the server", async () => {
    change({ title: "Weekly review" });
    expect(seen()[0]!.title).toBe("Weekly review");
    expect(cached()[0]!.title).toBe("Review");
    expect(calls[0]!.args).toEqual([
      "b", { expectedProviderReadRetiredGeneration: 0, expectedRevision: 1, patch: { title: "Weekly review" } }, { key: expect.any(String), userId: USER },
    ]);
    await answer(0, { ...saved, revision: 2, title: "Weekly review" });
    expect(seen()[0]).toMatchObject({ revision: 2, title: "Weekly review" });
    expect(failed()).toEqual([]);
  });

  it("sends nothing when nothing changed", () => {
    expect(change({})).toBe(saved);
    expect(calls).toHaveLength(0);
    expect(store.getSnapshot().held.size).toBe(0);
  });

  it("waits for the one before it and names the revision that one made", async () => {
    change({ percentComplete: 50, status: "in-process" });
    const [between] = seen();
    change({ percentComplete: 0, status: "needs-action" }, between);
    expect(seen()[0]!.status).toBe("needs-action");
    expect(calls).toHaveLength(1);
    await answer(0, { ...saved, percentComplete: 50, revision: 2, status: "in-process" });
    expect(sent(1)).toMatchObject({ expectedRevision: 2, patch: { status: "needs-action" } });
  });

  it("goes on top of a newer copy that is the same where it changed something", () => {
    seed([{ ...saved, description: "Agenda", revision: 2 }]);
    expect(change({ title: "Weekly review" })).toMatchObject({ description: "Agenda", title: "Weekly review" });
    expect(sent(0)).toMatchObject({ expectedRevision: 2, patch: { title: "Weekly review" } });
  });

  it("lets the server compare when the newer copy differs there, or was read under another authorization", () => {
    seed([{ ...saved, revision: 2, title: "Theirs" }]);
    expect(change({ title: "Mine" })).toBeUndefined();
    seed([{ ...saved, providerReadRetiredGeneration: 1, revision: 3 }]);
    expect(change({ title: "Mine" })).toBeUndefined();
    expect(calls).toHaveLength(0);
  });

  it("lets the server go first without a network", () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    expect(change({ title: "Mine" })).toBeUndefined();
    expect(store.create(fresh)).toBeUndefined();
    expect(store.remove(saved)).toBe(false);
  });

  it("repeats the same request after a lost answer, whatever was read meanwhile", async () => {
    vi.useFakeTimers();
    change({ title: "Weekly review" });
    const next = await loseAll();
    expect(seen()[0]!.title).toBe("Weekly review");
    await read([{ ...saved, providerReadRetiredGeneration: 1, revision: 2 }]);
    expect(calls).toHaveLength(next);
    await act(() => vi.advanceTimersByTimeAsync(4_000));
    expect(calls).toHaveLength(next + 1);
    expect(calls[next]!.args).toEqual(calls[0]!.args);
  });

  it("reads the tasks and their deliveries again once it is saved", async () => {
    const invalidate = vi.spyOn(client, "invalidateQueries");
    change({ title: "Weekly review" });
    await answer(0, { ...saved, revision: 2, title: "Weekly review" });
    expect(invalidate.mock.calls.map(([filters]) => filters!.queryKey)).toEqual([listKey, queryKeys.delivery(getServerOrigin(), USER)]);
  });

  it("shows what the server made of the other fields before a list has it", async () => {
    change({ title: "Weekly review" });
    await answer(0, { ...saved, sequence: 7, revision: 2, title: "Weekly review" });
    expect(seen()[0]!.sequence).toBe(7);
  });

  it("is still open when the session belongs to somebody else", async () => {
    change({ title: "Weekly review" });
    await refuse(0, new TaskMutationError({ code: SESSION_USER_CHANGED_CODE, error: "Another account.", localCommitted: false }, 412));
    expect(failed()).toEqual([]);
    expect(seen()[0]!.title).toBe("Weekly review");
  });

  it("was saved when the server has nothing more to say about it: the task is gone since", async () => {
    change({ title: "Weekly review" });
    await answer(0, null);
    expect(seen()).toEqual([]);
    expect(failed()).toEqual([]);
  });
});

describe("a repetition that the other calendar cannot store", () => {
  const daily = { recurrence: "FREQ=DAILY" };

  it("shows the saved rule again and keeps the draft with its reason", async () => {
    change(daily);
    await refuse(0, new ApiError("This calendar cannot repeat tasks.", 403));
    expect(seen()[0]!.recurrence).toBe("FREQ=WEEKLY");
    expect(failed()[0]!.op).toMatchObject({ reason: "This calendar cannot repeat tasks.", state: "refused" });
  });

  it("keeps a plain edit that was saved although the delivery is blocked", async () => {
    change({ title: "Weekly review" });
    await answer(0, { ...saved, revision: 2, title: "Weekly review" });
    expect(seen()[0]).toMatchObject({ recurrence: "FREQ=WEEKLY", title: "Weekly review" });
    expect(failed()).toEqual([]);
  });

  it("puts an edit on top of the task that was healed meanwhile", async () => {
    change({ title: "Weekly review" });
    await refuse(0, changed({ ...saved, recurrence: null, revision: 2 }));
    expect(sent(1)).toMatchObject({ expectedRevision: 2, patch: { title: "Weekly review" } });
    expect(seen()[0]).toMatchObject({ recurrence: null, title: "Weekly review" });
    expect(failed()).toEqual([]);
  });

  it("asks when the healing changed the same field", async () => {
    change(daily);
    await refuse(0, changed({ ...saved, recurrence: null, revision: 2 }));
    expect(calls).toHaveLength(1);
    expect(seen()[0]!.recurrence).toBeNull();
    expect(failed()[0]!.op.state).toBe("conflict");
    store.insist(failed()[0]!.op);
    expect(sent(1)).toMatchObject({ expectedRevision: 2, patch: { recurrence: "FREQ=DAILY" } });
  });

  it("names the authorization of the healed copy", async () => {
    change({ title: "Weekly review" });
    await refuse(0, changed({ ...saved, providerReadRetiredGeneration: 1, revision: 2 }));
    expect(sent(1)).toMatchObject({ expectedProviderReadRetiredGeneration: 1, expectedRevision: 2 });
  });
});

describe("a 409 of a server that does not send the task", () => {
  it("reads the task", async () => {
    vi.mocked(getTask).mockResolvedValue({ ...saved, description: "Agenda", revision: 2 });
    change({ title: "Weekly review" });
    await refuse(0, changed());
    expect(sent(1)).toMatchObject({ expectedRevision: 2, patch: { title: "Weekly review" } });
  });

  it("stays open when the task cannot be read", async () => {
    change({ title: "Weekly review" });
    await refuse(0, changed());
    expect(failed()).toEqual([]);
    expect(seen()[0]!.title).toBe("Weekly review");
  });
});

describe("a new task", () => {
  it("is in the place where the server will list it, and can be changed", async () => {
    const created = store.create(fresh)!;
    expect(created).toMatchObject({ calendarIDs: ["home"], creatorID: USER, title: "Prepare" });
    expect(seen().map(({ id }) => id)).toEqual(["a", "b"]);
    change({ title: "Prepare slides" }, created);
    expect(seen()[0]!.title).toBe("Prepare slides");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args).toEqual([
      expect.objectContaining({ calendarID: "home", id: "a", title: "Prepare" }), { key: expect.any(String), userId: USER },
    ]);
    await answer(0, { ...saved, ...fresh, due: null, recurrence: null, revision: 1 });
    expect(sent(1)).toMatchObject({ expectedRevision: 1, patch: { title: "Prepare slides" } });
  });

  it("is sent as it is now when it was changed before it could be sent", async () => {
    vi.useFakeTimers();
    change({ title: "Weekly review" });
    calls[0]!.reject(new ApiError("Try later.", 503, undefined, undefined, undefined, Date.now() + 60_000));
    await vi.advanceTimersByTimeAsync(10);
    change({ priority: 1, title: "Prepare slides" }, store.create(fresh)!);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls.filter(({ name }) => name === "createTask").map(({ args }) => args[0])).toEqual([
      expect.objectContaining({ calendarID: "home", id: "a", priority: 1, title: "Prepare slides" }),
    ]);
  });

  it("is not lost when refused, and is created once more when asked", async () => {
    store.create(fresh);
    await refuse(0, new ApiError("You can no longer edit this calendar.", 403));
    expect(seen().map(({ id }) => id)).toEqual(["b"]);
    const [refused] = failed();
    expect(refused!.op).toMatchObject({ creates: true, state: "refused" });
    store.retry(refused!);
    expect(seen()[0]!.title).toBe("Prepare");
    expect(calls[1]!.args[0]).toEqual(calls[0]!.args[0]);
  });

  it("stays until a list has it", async () => {
    store.create(fresh);
    const made = { ...saved, ...fresh, revision: 1 };
    await answer(0, made);
    expect(seen()).toHaveLength(2);
    await read([made, saved]);
    expect(seen()).toHaveLength(2);
    expect(store.getSnapshot().held.size).toBe(0);
  });
});

describe("deleting", () => {
  it("hides the task at once and brings it back with a reason when refused", async () => {
    expect(store.remove(saved)).toBe(true);
    expect(seen()).toEqual([]);
    expect(calls[0]).toMatchObject({
      args: [{ id: "b", providerReadRetiredGeneration: 0, revision: 1 }, undefined, { key: expect.any(String), userId: USER }], name: "removeTask",
    });
    await refuse(0, new ApiError("You can no longer edit this calendar.", 403));
    expect(seen()).toEqual([saved]);
    expect(failed()[0]!.op).toMatchObject({ patch: null, state: "refused" });
  });

  it("repeats the same request after a lost answer, whatever was read meanwhile", async () => {
    vi.useFakeTimers();
    store.remove(saved);
    const next = await loseAll();
    await read([{ ...saved, providerReadRetiredGeneration: 1, revision: 2 }]);
    expect(calls).toHaveLength(next);
    await act(() => vi.advanceTimersByTimeAsync(4_000));
    const [first, again] = [calls[0]!.args[0] as Task, calls[next]!.args[0] as Task];
    expect([again.revision, again.providerReadRetiredGeneration]).toEqual([first.revision, first.providerReadRetiredGeneration]);
  });

  it("shows the task again when it was only taken out of one calendar", async () => {
    store.remove(saved);
    await answer(0, { id: "b", removed: false, revision: 2, task: { ...saved, revision: 2 } });
    expect(seen()[0]).toMatchObject({ id: "b", revision: 2 });
  });

  it("asks first when somebody changed the task before", async () => {
    store.remove(saved);
    await refuse(0, changed({ ...saved, revision: 2, title: "Theirs" }));
    expect(seen()[0]!.title).toBe("Theirs");
    expect(failed()[0]!.op.state).toBe("conflict");
  });

  it("is done when the task is no longer there", async () => {
    store.remove(saved);
    await refuse(0, changed(null));
    expect(seen()).toEqual([]);
    expect(failed()).toEqual([]);
  });

  it("offers the content of an edited task that was deleted elsewhere, under a new identity", async () => {
    change({ title: "Weekly review" });
    await refuse(0, changed(null));
    const [gone] = failed();
    expect(gone!.op.state).toBe("gone");
    const again = store.recreated(gone!);
    expect(again).toMatchObject({ calendarID: "home", recurrence: "FREQ=WEEKLY", title: "Weekly review" });
    expect(again.id).not.toBe(saved.id);
  });
});
