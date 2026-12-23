import type { Event } from "@musubi/types";
import type { Query, QueryClient } from "@tanstack/react-query";
import type { EventsResponse, RemoveEventResponse } from "~/api/contracts";
import { getServerOrigin } from "~/api/query-keys";

export function eventQueryPrefix(userId: string) {
  return ["events", getServerOrigin(), userId] as const;
}

export type ReceiptGuard = (query: Query) => boolean;

/** Put a saved event into the cached answers that do not hold a newer one. */
export function upsertEvent(
  queryClient: QueryClient,
  userId: string,
  event: Event,
  guard: ReceiptGuard,
) {
  queryClient.setQueriesData<EventsResponse>(
    { queryKey: eventQueryPrefix(userId), predicate: guard },
    (current) =>
      current
        ? current.events.some(
            (saved) =>
              saved.id === event.id &&
              (saved.revision ?? 0) > (event.revision ?? 0),
          )
          ? current
          : {
              ...current,
              deletedIds: current.deletedIds.filter(
                (eventId) => eventId !== event.id,
              ),
              events: [
                ...current.events.filter(
                  (currentEvent) => currentEvent.id !== event.id,
                ),
                event,
              ],
            }
        : current,
  );
}

export function applyRemoval(
  queryClient: QueryClient,
  userId: string,
  event: Event,
  result: RemoveEventResponse,
  guard: ReceiptGuard,
) {
  queryClient.setQueriesData<EventsResponse>(
    { queryKey: eventQueryPrefix(userId), predicate: guard },
    (current) => {
      if (!current) return current;
      const cached = current.events.find((item) => item.id === result.id);
      if ((cached?.revision ?? 0) > (result.revision ?? event.revision ?? 0))
        return current;

      if (result.removed) {
        return {
          ...current,
          deletedIds: Array.from(new Set([...current.deletedIds, result.id])),
          events: current.events.filter(
            (currentEvent) => currentEvent.id !== result.id,
          ),
        };
      }

      return {
        ...current,
        events: current.events.map((currentEvent) =>
          currentEvent.id === result.id
            ? (result.event ?? {
                ...event,
                revision: result.revision,
                calendars: result.calendars,
              })
            : currentEvent,
        ),
      };
    },
  );
}

/**
 * Apply only to the exact query instances/data observed at request start.
 * Navigation may populate another range while this request is pending; that
 * newer snapshot (including absence) must never receive the old receipt.
 */
export function captureReceipt(queryClient: QueryClient, userId: string): ReceiptGuard {
  const snapshots = new Map(
    queryClient
      .getQueryCache()
      .findAll({ queryKey: eventQueryPrefix(userId) })
      .map((query) => [query, query.state.data]),
  );
  return (query) =>
    snapshots.has(query) && snapshots.get(query) === query.state.data;
}

/** Take over what a failed write says the server holds now. */
export function applyCurrent(
  queryClient: QueryClient,
  userId: string,
  current: Event & { deletedAt?: Date | null },
  guard: ReceiptGuard,
) {
  if (!current.deletedAt) return upsertEvent(queryClient, userId, current, guard);
  applyRemoval(
    queryClient,
    userId,
    current,
    { calendars: [], id: current.id, removed: true, revision: current.revision },
    guard,
  );
}
