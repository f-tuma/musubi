import type { Answer, Op } from "@musubi/optimistic";
import { TaskMutationError, type Task, type TaskCreate, type TaskUpdate } from "@musubi/types";
import type { QueryClient } from "@tanstack/react-query";
import { getServerOrigin, queryKeys } from "~/api/query-keys";
import { createTask, getTask, patchTask, removeTask, type WriteAttempt } from "~/api/resources";
import { createChangeStore, revisionOf, storePerAccount, type Accepted, type Attempt, type ChangeSnapshot, type Failed } from "./change-store";
import { agreeOn, changedFields, contentPatch, taskCreation, taskDocument, withFields } from "@musubi/calendar/task-fields";

export type TaskStore = ReturnType<typeof createTaskStore>;

export type FailedTask = Failed<"task", Task>;

/** The person's unconfirmed changes to tasks. */
function createTaskStore(queryClient: QueryClient, userId: string, left: number) {
  const prefix = queryKeys.tasks(getServerOrigin(), userId);
  const deliveries = queryKeys.delivery(getServerOrigin(), userId);
  /** The provider generation that each task's newest request named. */
  const generations = new Map<string, { generation: number; key: string }>();

  const { core, shared } = createChangeStore<"task", Task>(queryClient, userId, left, {
    attempt,
    document: taskDocument,
    duplicate: "task-mutation-duplicate",
    find: ({ id }) => getTask(id),
    forgotten: (id) => generations.delete(id),
    itemsOf: (data) => (data as { tasks: Task[] } | undefined)?.tasks ?? [],
    name: "task",
    prefix,
    reason: (error, op) => (error instanceof Error ? error.message : `The server did not accept ${op.patch ? "this change" : "the deletion"}.`),
    refresh() {
      void queryClient.invalidateQueries({ queryKey: prefix });
      void queryClient.invalidateQueries({ queryKey: deliveries });
    },
    withFields,
  });

  /** A repeat has to be the same request, whatever was read in between. */
  function generationFor(task: Task, key: string) {
    const known = generations.get(task.id);
    if (known?.key === key) return known.generation;
    const generation = task.providerReadRetiredGeneration ?? 0;
    generations.set(task.id, { generation, key });
    return generation;
  }

  function attempt(task: Task, op: Op, sent: WriteAttempt): Attempt {
    const generation = generationFor(task, op.key);

    /** Nothing in the answer: it was saved, and since then it was deleted. */
    function accept(saved: Task | null): Accepted {
      if (!saved) return { document: { fields: null, rev: op.baseRev + 1 }, rev: op.baseRev + 1, type: "accepted" };
      const rev = saved.revision ?? op.baseRev;
      core.items.set(saved.id, saved);
      return { document: taskDocument(saved, rev), rev, type: "accepted" };
    }

    const sendCreation = async () => accept(await createTask(taskCreation(withFields(task, op.patch!)), sent));

    const sendEdit = async () => accept(await patchTask(task.id, {
      expectedProviderReadRetiredGeneration: generation, expectedRevision: op.baseRev, patch: contentPatch(op.patch!),
    }, sent));

    async function sendRemoval(): Promise<Accepted> {
      const result = await removeTask({ ...task, providerReadRetiredGeneration: generation, revision: op.baseRev }, undefined, sent);
      if (!result.removed && result.task) return accept(result.task);
      return { document: { fields: null, rev: result.revision }, rev: result.revision, type: "accepted" };
    }

    async function read(error: unknown): Promise<Answer | undefined> {
      if (!(error instanceof TaskMutationError)) return undefined;
      let current = error.task;
      if (current === undefined && error.code === "task-source-changed") {
        // An older server says that it changed, but not to what.
        try {
          current = await getTask(task.id);
        } catch {
          return { type: "lost" };
        }
      }
      if (current === undefined) return undefined;
      if (!current) return { current: { fields: null, rev: op.baseRev }, type: "conflicted" };
      core.items.set(current.id, current);
      return { current: taskDocument(current, revisionOf(current)), type: "conflicted" };
    }

    if (!op.patch) return { read, save: sendRemoval };
    return { read, save: op.creates ? sendCreation : sendEdit };
  }

  /**
   * The saved task a change may go on top of at once: the one the person saw,
   * or a newer one that is the same wherever they changed something.
   */
  function ready(seen: Task, edited: TaskUpdate) {
    const saved = core.ready(seen);
    if (saved || !navigator.onLine || seen.revision === undefined) return saved;
    const newer = core.saved(seen.id);
    // What was read under an authorization that ended may not go back.
    if (newer?.providerReadRetiredGeneration !== seen.providerReadRetiredGeneration) return undefined;
    return newer && agreeOn(seen, newer, changedFields(seen, edited)) ? newer : undefined;
  }

  return {
    ...shared,
    /** Shows the new task now, or returns nothing when the server must go first. */
    create(task: TaskCreate): Task | undefined {
      if (!navigator.onLine) return undefined;
      const { calendarID } = task;
      return core.create({
        ...task,
        calendarIDs: [calendarID],
        capabilities: { delete: true, edit: true, fork: false, link: false, unlinkCalendarIDs: [] },
        creatorID: userId,
        originCalendarID: calendarID,
        sequence: 0,
      });
    },
    /** What the person should see instead of the cached list. */
    overlay(list: Task[], snapshot: ChangeSnapshot): Task[] {
      const { seen } = core.overlay(list, snapshot);
      const listed = new Set(list.map((task) => task.id));
      // The server lists tasks by id, so a new one is already in its place.
      return seen.every((task) => listed.has(task.id)) ? seen : seen.toSorted((one, other) => (one.id < other.id ? -1 : 1));
    },
    /** A new task with the content of one that someone else deleted. */
    recreated: ({ item, op }: FailedTask): TaskCreate =>
      ({ ...taskCreation(withFields(item, { ...op.was, ...op.patch })), id: crypto.randomUUID() }),
    /** Shows the deletion now, or returns false when the server must go first. */
    remove(task: Task) {
      const saved = core.ready(task);
      if (saved) core.remove(saved);
      return saved !== undefined;
    },
    /** Shows the edit of the seen task now, or returns nothing when the server must go first. */
    update(seen: Task, edited: TaskUpdate): Task | undefined {
      const saved = ready(seen, edited);
      if (!saved) return undefined;
      const patch = changedFields(seen, edited);
      return Object.keys(patch).length ? core.edit(saved, patch) : seen;
    },
  };
}

const stores = storePerAccount(createTaskStore);
export const getTaskStore = stores.get;
export const stopTaskStore = stores.stop;
export const countUnsavedTasks = stores.count;
