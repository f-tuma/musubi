import type { QueryClient } from "@tanstack/react-query";
import { countUnsavedEvents, stopEventStore } from "./event-store";
import { countUnsavedTasks, stopTaskStore } from "./task-store";

/** How many changes would be lost if the tab closed now. */
export function countUnsaved(queryClient: QueryClient): number {
  return countUnsavedEvents(queryClient) + countUnsavedTasks(queryClient);
}

/** The session is over. Returns how many changes were not saved. */
export function stopChangeStores(queryClient: QueryClient): number {
  return stopEventStore(queryClient) + stopTaskStore(queryClient);
}
