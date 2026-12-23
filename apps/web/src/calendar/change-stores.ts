import type { QueryClient } from "@tanstack/react-query";
import { stopEventStore } from "./event-store";
import { stopTaskStore } from "./task-store";

/** The session is over. Returns how many changes were not saved. */
export function stopChangeStores(queryClient: QueryClient): number {
  return stopEventStore(queryClient) + stopTaskStore(queryClient);
}
