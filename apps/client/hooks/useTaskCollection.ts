import { useCallback, useEffect, useMemo, useRef } from "react";
import { useServer } from "@/contexts/ServerContext";
import { useStore } from "zustand";
import { useApi } from "@/services/api";
import { taskChanges } from "@/services/taskChanges";
import { refreshTasks, startTaskCollectionSync, taskCollectionScope } from "@/services/taskCollection";
import { emptyTaskCollection, useTasksStore } from "@/store/useTasksStore";

export function useTaskCollection() {
  const { apiUrl, authClient } = useServer();
  const scope = taskCollectionScope(apiUrl, authClient.useSession().data?.user.id);
  const api = useApi();
  const apiRef = useRef(api);
  useEffect(() => { apiRef.current = api; }, [api]);
  const state = useTasksStore();
  // Scope mismatch hides private rows in this render, before effects can reset.
  const collection = state.scope === scope ? state : emptyTaskCollection;
  useEffect(() => startTaskCollectionSync(scope, apiRef.current), [scope]);
  const refresh = useCallback((providerSync = false) => refreshTasks(scope, apiRef.current, { providerSync }), [scope]);
  const changes = useStore(taskChanges.store);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `apply` reads `changes`.
  const tasks = useMemo(() => state.scope === scope ? taskChanges.apply(collection.tasks) : collection.tasks, [collection.tasks, changes, state.scope, scope]);
  return { ...collection, tasks, scope, apiRef, refresh };
}
