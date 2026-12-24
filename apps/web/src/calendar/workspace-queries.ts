import { CalendarTimeError } from "./calendar-time-error";
import { expandRecurringEvents } from "@musubi/calendar";
import type { Event } from "@musubi/types";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useCallback, useMemo, useState } from "react";
import { useEventStore } from "./use-change-store";
import { useFederatedWorkspace } from "./federated-workspace";
import { parseDateKey } from "./calendar-math";
import { viewDefinition, type CalendarViewId } from "./view-registry";
import {
  getCalendars,
  getEvents,
  getPages,
  getSettings,
} from "~/api/resources";
import { getServerOrigin, queryKeys } from "~/api/query-keys";

export function getVisibleMonthRange(date: string) {
  return viewDefinition("month").range(parseDateKey(date));
}

export function getWorkspaceRange(date: string, view: CalendarViewId) {
  return viewDefinition(view).range(parseDateKey(date));
}

// Expand recurrence for one range/view. Shared so home and federated events go
// through identical logic — a federated event must render like any other.
export function expandForView(
  activeEvents: Event[],
  range: { end: Date; start: Date },
  view: CalendarViewId,
  consumerTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone,
) {
  try {
    const { expandsRecurringOnly } = viewDefinition(view);
    const recurringEvents = expandRecurringEvents(
      activeEvents,
      range.start,
      new Date(range.end.getTime() - 1),
      { consumerTimeZone, includeAllNonRecurring: expandsRecurringOnly },
    );

    return recurringEvents.filter((event) => !event.isCanceled);
  } catch (cause) {
    throw new CalendarTimeError("calendar", cause);
  }
}

export function useWorkspaceQueries(
  date: string,
  userId: string,
  view: CalendarViewId,
) {
  const enabled = typeof window !== "undefined";
  const consumerTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const origin = getServerOrigin();
  // Memoized so downstream memos (and the event query key) see a stable object.
  const range = useMemo(() => getWorkspaceRange(date, view), [date, view]);
  const calendars = useQuery({
    enabled,
    queryFn: ({ signal }) => getCalendars(signal),
    queryKey: queryKeys.calendars(origin, userId),
  });
  const settings = useQuery({
    enabled,
    queryFn: ({ signal }) => getSettings(signal),
    queryKey: queryKeys.settings(origin, userId),
    // A restored pre-mutation snapshot must not resurrect onboarding online.
    staleTime: 0,
  });
  const pages = useQuery({
    enabled,
    queryFn: ({ signal }) => getPages(signal),
    queryKey: queryKeys.pages(origin, userId),
    // A reload can restore the snapshot written just before a page was saved.
    // Revalidate it immediately so saved filters are not temporarily reverted.
    staleTime: 0,
  });
  const eventsKey = queryKeys.eventRange({
    // The current endpoint is user-scoped rather than calendar-filtered.
    // This sentinel is replaced by exact IDs when the range endpoint lands.
    calendarIds: ["@all"],
    end: range.end,
    filterFingerprint: view,
    serverOrigin: origin,
    start: range.start,
    userId,
  });
  const events = useQuery({
    enabled,
    // Changing date or view changes the key. Without this the query is pending
    // again and the workspace is replaced by a loading screen — losing the
    // calendar, the focused element and the scroll position on every step
    // through the year. The stale range stays on screen, marked as refreshing,
    // until the new one arrives.
    placeholderData: keepPreviousData,
    queryFn: ({ signal }) =>
      getEvents(view === "agenda" ? undefined : range, signal),
    queryKey: eventsKey,
  });
  // React Query drops the previous range when reading the new one fails. The
  // calendar stays with what this account had loaded last. A placeholder may
  // still be another account's.
  const [lastEvents, setLastEvents] = useState<{ data: typeof events.data; userId: string }>({ data: undefined, userId });
  if (events.data && !events.isPlaceholderData && (lastEvents.data !== events.data || lastEvents.userId !== userId)) {
    setLastEvents({ data: events.data, userId });
  }
  const loadedEvents = events.data ?? (lastEvents.userId === userId ? lastEvents.data : undefined);
  // Calendars on other Musubi servers. Kept as its own query so an unreachable
  // server degrades to a status row instead of failing the whole workspace.
  const federated = useFederatedWorkspace(userId);

  const mergedCalendars = useMemo(
    () => [...(calendars.data ?? []), ...(federated.data?.calendars ?? [])],
    [calendars.data, federated.data],
  );
  // Unconfirmed changes are laid over the answer here, on every read. The cache
  // itself, and so the copy on disk, only holds what the server sent.
  const { snapshot, store } = useEventStore(userId);
  const overlayEvents = useCallback(
    (list: Event[]) => (store ? store.overlay(list, snapshot) : list),
    [store, snapshot],
  );
  const merged = useMemo(() => {
    if (!loadedEvents) return { data: undefined, error: undefined };
    try {
      const home = overlayEvents(loadedEvents.events);
      const remote = federated.data?.events ?? [];
      return {
        data: {
          ...loadedEvents,
          baseEvents: [...home, ...remote].filter((event) => !event.isCanceled),
          events: [home, remote].flatMap((source) =>
            expandForView(source, range, view, consumerTimeZone)),
        },
        error: undefined,
      };
    } catch (cause) {
      return {
        data: undefined,
        error:
          cause instanceof CalendarTimeError
            ? cause
            : new CalendarTimeError("calendar", cause),
      };
    }
  }, [loadedEvents, federated.data, overlayEvents, range, view, consumerTimeZone]);

  return {
    calendars,
    events,
    eventsKey,
    federated,
    /** The events on screen: of this range, or the last ones when it could not be read. */
    loadedEvents,
    mergedCalendars,
    mergedEvents: merged.data,
    expansionError: merged.error,
    overlayEvents,
    pages,
    range,
    settings,
  };
}
