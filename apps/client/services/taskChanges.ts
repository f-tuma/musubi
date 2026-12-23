import { changedFields, contentPatch, taskCreation, taskDocument, taskProgress, withFields } from "@musubi/calendar/task-fields";
import type { Op } from "@musubi/optimistic";
import { TaskMutationError, TaskSchema, type Task, type TaskCreate, type TaskStatus, type TaskUpdate } from "@musubi/types";
import { showToast } from "@/components/ui/Toast";
import { statusOf } from "@/lib/network";
import type { useApi } from "@/services/api";
import { useTasksStore } from "@/store/useTasksStore";
import { uuidv7 } from "uuidv7";
import { createChanges, type Accepted, type Attempt, type Failed, type Sent, type Verdict } from "./changes";
import { acceptTaskMutation, runTaskMutation, type TaskCollectionApi } from "./taskCollection";

export type TaskChangeApi = TaskCollectionApi & Pick<ReturnType<typeof useApi>, "createTask" | "getTask" | "patchTask" | "removeTask">;
export type TaskChangeContext = Readonly<{ api: TaskChangeApi; scope: string | null }>;

const generationOf = (task: Task) => task.providerReadRetiredGeneration ?? 0;
const savedTask = (id: string) => useTasksStore.getState().tasks.find((task) => task.id === id);

/** The person's unconfirmed changes to tasks. */
export const taskChanges = createChanges<Task, TaskChangeContext>({
  attempt,
  // What was read under an authorization that ended may not go back.
  comparable: (seen, saved) => generationOf(seen) === generationOf(saved),
  document: taskDocument,
  duplicate: "task-mutation-duplicate",
  find: ({ id }, { api }) => api.getTask(id),
  name: "task",
  parse: (value) => TaskSchema.parse(value),
  saved: savedTask,
  tell: (message) => showToast({ message }),
  withFields,
});

function attempt(task: Task, op: Op, sent: Sent, { api, scope }: TaskChangeContext): Attempt {
  const base = { ...task, revision: op.baseRev };

  function request() {
    if (!op.patch) return api.removeTask(base, undefined, sent);
    if (op.creates) return api.createTask(taskCreation(withFields(task, op.patch)), sent);
    return api.patchTask(base, contentPatch(op.patch), sent);
  }

  async function save(): Promise<Accepted> {
    let answer: Task | null = null;
    await runTaskMutation(scope, api, task.id, async () => (answer = await request()));
    // Nothing in the answer: it is deleted, now or since it was saved.
    const saved = answer as Task | null;
    const rev = saved?.revision ?? op.baseRev + 1;
    return { document: saved ? taskDocument(saved, rev) : { fields: null, rev }, rev, type: "accepted" };
  }

  async function read(error: unknown): Promise<Verdict | undefined> {
    if (!op.patch && statusOf(error) === 404) {
      // Deleted already, perhaps by an earlier attempt of this change.
      acceptTaskMutation(scope, task.id, null);
      return { answer: { current: { fields: null, rev: op.baseRev }, type: "conflicted" } };
    }
    if (!(error instanceof TaskMutationError)) return undefined;
    let current = error.task;
    if (current === undefined && error.code === "task-source-changed") {
      // An older server says that it changed, but not to what.
      try {
        current = await api.getTask(task.id);
      } catch {
        return { answer: { type: "lost" } };
      }
    }
    if (current === undefined) return undefined;
    acceptTaskMutation(scope, task.id, current);
    const document = current ? taskDocument(current, current.revision ?? op.baseRev) : { fields: null, rev: op.baseRev };
    return { answer: { current: document, type: "conflicted" } };
  }

  return { read, save };
}

/** Goes on with the changes whenever the server has said which tasks there are. */
export function startTaskChanges(scope: string, api: () => TaskChangeApi): () => void {
  let seen = useTasksStore.getState().lastSyncedAt;
  return useTasksStore.subscribe(({ lastSyncedAt, refreshing, status }) => {
    // A list from the cache says what the server had before.
    if (status === "cached") seen = lastSyncedAt;
    if (status !== "ready" || refreshing || lastSyncedAt === seen) return;
    seen = lastSyncedAt;
    taskChanges.ready({ api: api(), scope });
  });
}

/** Shows a new task now and resolves when it is saved. */
export function addTask(task: TaskCreate, userId: string, context: TaskChangeContext): Promise<Task> {
  const { calendarID } = task;
  return taskChanges.create({
    ...task,
    calendarIDs: [calendarID],
    capabilities: { delete: true, edit: true, fork: false, link: false, unlinkCalendarIDs: [] },
    creatorID: userId,
    originCalendarID: calendarID,
    sequence: 0,
  }, context);
}

/** Shows an edit of the seen task now and resolves when it is saved. */
export async function updateTask(seen: Task, edited: TaskUpdate, context: TaskChangeContext, options?: { keep: boolean }): Promise<Task> {
  const patch = changedFields(seen, edited);
  return Object.keys(patch).length ? taskChanges.edit(seen, patch, context, options) : seen;
}

export type QuickTaskChange = { status: TaskStatus } | { priority: number };

/** One tap: a failure stays in the list of unsaved changes. */
export function changeTask(task: Task, change: QuickTaskChange, context: TaskChangeContext) {
  const edited = { ...task, ...("status" in change ? taskProgress(task, change.status) : change) };
  return updateTask(task, edited, context, { keep: true });
}

/** Makes a task anew that someone else deleted, with the person's changes. */
export function recreateTask({ item, op }: Failed<Task>, userId: string, context: TaskChangeContext) {
  return addTask(taskCreation({ ...withFields(item, { ...op.was, ...op.patch }), id: uuidv7() }), userId, context);
}

/** Resolves when the task is gone from the screen. */
export const removeTask = (task: Task, context: TaskChangeContext) => taskChanges.remove(task, context);

/** A write that shows nothing before the server confirms it goes after the changes on their way. */
export async function latestTask(task: Task): Promise<Task> {
  const revision = await taskChanges.settled(task.id, task.revision ?? 0);
  return { ...task, revision: revision || undefined };
}
