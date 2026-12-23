import type { Task, TaskCreate, TaskUpdate } from "@musubi/types";
import { useQueryClient } from "@tanstack/react-query";
import { getServerOrigin, queryKeys } from "~/api/query-keys";
import { createTask, forkTask, linkTask, removeTask, updateTask } from "~/api/resources";
import { taskForkAttempts } from "~/api/task-fork-attempts";
import { getTaskStore } from "./task-store";

/**
 * The person sees a change to a task at once. A change that reaches another
 * calendar, or cannot be compared here, waits for the server.
 */
export function useTaskMutations(userId: string) {
  const queryClient = useQueryClient();
  const store = () => getTaskStore(queryClient, userId);

  async function refreshed<R>(write: () => Promise<R>): Promise<R> {
    try {
      return await write();
    } finally {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.tasks(getServerOrigin(), userId) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.delivery(getServerOrigin(), userId) }),
      ]);
    }
  }

  /** The task as it is once the changes already on their way are saved. */
  async function settled(task: Task): Promise<Task> {
    return task.revision === undefined ? task : { ...task, revision: await store().settled(task.id, task.revision) };
  }

  return {
    createTask: async (task: TaskCreate): Promise<Task | null> => store().create(task) ?? refreshed(() => createTask(task)),
    forkTask: (task: Task, calendarID: string) => refreshed(async () => {
      const attempt = taskForkAttempts.get(JSON.stringify([getServerOrigin(), userId]), await settled(task), calendarID);
      try {
        const saved = await forkTask(attempt);
        taskForkAttempts.acknowledge(attempt.operationId);
        return saved;
      } catch (error) {
        taskForkAttempts.acknowledgeRejection(attempt.operationId, error);
        throw error;
      }
    }),
    linkTask: (task: Task, calendarID: string) => refreshed(async () => linkTask(await settled(task), calendarID)),
    async removeTask(task: Task, unlinkCalendarID?: string): Promise<void> {
      if (!unlinkCalendarID && store().remove(task)) return;
      await refreshed(async () => removeTask(await settled(task), unlinkCalendarID));
    },
    /** `seen` is the task that the person had in front of them. */
    updateTask: async (seen: Task, edited: TaskUpdate): Promise<Task | null> =>
      store().update(seen, edited) ?? refreshed(async () => {
        const { revision } = await settled(seen);
        return updateTask(seen.id, { ...edited, expectedRevision: revision });
      }),
  };
}
