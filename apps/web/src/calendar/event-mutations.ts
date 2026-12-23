import {
  EventMutationError,
  requireEventRevision,
  type Event,
  type EventScopeRequest,
  type EventWriteRequest,
} from "@musubi/types";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { Attendee } from "~/api/contracts";
import {
  applyEventScope,
  createEvent,
  forkEvent,
  linkEvent,
  removeEvent,
  setAttendance,
  updateEvent,
} from "~/api/resources";
import { getServerOrigin, queryKeys } from "~/api/query-keys";
import { useMemo } from "react";
import type { AttendanceChoice } from "./attendance";
import {
  applyCurrent,
  applyRemoval,
  captureReceipt,
  eventQueryPrefix,
  upsertEvent,
  type ReceiptGuard,
} from "./event-cache";
import { getEventStore } from "./event-store";
import { useFederatedWorkspace } from "./federated-workspace";
import {
  connectionForCalendar,
  connectionForEvent,
  federatedConnectionMap,
} from "./federation-routing";

/** The same write, made on the revision the server holds after earlier changes. */
function atRevision(event: EventWriteRequest, revision: number): EventWriteRequest {
  if (event.revision === revision) return event;
  const { scopeEdit } = event;
  return {
    ...event,
    revision,
    ...(scopeEdit && {
      scopeEdit: { ...scopeEdit, updates: scopeEdit.updates.map((update) => ({ ...update, revision })) },
    }),
  };
}

export function useEventMutations(userId: string) {
  const queryClient = useQueryClient();
  const prefix = eventQueryPrefix(userId);
  // Cached by useWorkspaceQueries — reading it here keeps the routing decision
  // out of every call site.
  const federated = useFederatedWorkspace(userId);
  const connections = useMemo(
    () => federatedConnectionMap(federated.data?.calendars ?? []),
    [federated.data],
  );
  const federatedKey = queryKeys.federated(getServerOrigin(), userId);

  // Writes that need the server's word first line up behind the changes to the
  // same event that are already on screen.
  const settled = (event: Pick<Event, "id" | "revision">, connectionId?: string) =>
    connectionId || event.revision === undefined
      ? Promise.resolve(event.revision)
      : getEventStore(queryClient, userId).settled(event.id, event.revision);

  const refreshEvents = () =>
    queryClient.invalidateQueries({ queryKey: prefix });
  const refreshFederated = () =>
    queryClient.invalidateQueries({ queryKey: federatedKey });

  // Federated events live in the federation query, not the home event cache, so
  // a remote write refetches that server instead of patching local rows.
  const applyWrite = (
    event: Event,
    guard: ReceiptGuard,
    connectionId?: string,
  ) => {
    if (connectionId) {
      void refreshFederated();
      return;
    }
    upsertEvent(queryClient, userId, event, guard);
    void refreshEvents();
  };

  const reconcileMutationFailure = (
    error: unknown,
    guard: ReceiptGuard,
    connectionId?: string,
  ) => {
    if (error instanceof EventMutationError && error.current && !connectionId)
      applyCurrent(queryClient, userId, error.current, guard);
    void refreshEvents();
    void refreshFederated();
  };

  const captureReceiptGuard = () => captureReceipt(queryClient, userId);
  const rejectReceipt: ReceiptGuard = () => false;

  const create = useMutation({
    onMutate: captureReceiptGuard,
    mutationFn: (event: Event) =>
      createEvent(event, connectionForEvent(connections, event)),
    onError: (error, input, guard) =>
      reconcileMutationFailure(
        error,
        guard ?? rejectReceipt,
        connectionForEvent(connections, input),
      ),
    onSuccess: (event, input, guard) => {
      applyWrite(
        event,
        guard ?? rejectReceipt,
        connectionForEvent(connections, input),
      );
    },
  });
  const update = useMutation({
    onMutate: captureReceiptGuard,
    mutationFn: async (event: Event) => {
      const connectionId = connectionForEvent(connections, event);
      const revision = await settled(event, connectionId);
      return updateEvent(revision === undefined ? event : atRevision(event, revision), connectionId);
    },
    onError: (error, input, guard) =>
      reconcileMutationFailure(
        error,
        guard ?? rejectReceipt,
        connectionForEvent(connections, input),
      ),
    onSuccess: (event, input, guard) => {
      applyWrite(
        event,
        guard ?? rejectReceipt,
        connectionForEvent(connections, input),
      );
    },
  });
  const remove = useMutation({
    onMutate: captureReceiptGuard,
    mutationFn: async (event: Event) => {
      const connectionId = connectionForEvent(connections, event);
      return removeEvent({ ...event, revision: await settled(event, connectionId) }, connectionId);
    },
    onError: (error, input, guard) =>
      reconcileMutationFailure(
        error,
        guard ?? rejectReceipt,
        connectionForEvent(connections, input),
      ),
    onSuccess: (result, event, guard) => {
      const connectionId = connectionForEvent(connections, event);
      if (connectionId) {
        void refreshFederated();
        return;
      }
      applyRemoval(queryClient, userId, event, result, guard ?? rejectReceipt);
      void refreshEvents();
    },
  });
  const link = useMutation({
    onMutate: captureReceiptGuard,
    mutationFn: async ({
      calendarId,
      eventId,
      expectedRevision,
    }: {
      calendarId: string;
      eventId: string;
      expectedRevision?: number;
    }) => {
      const connectionId = connectionForCalendar(connections, calendarId);
      const revision = await settled({ id: eventId, revision: expectedRevision }, connectionId);
      return linkEvent(eventId, requireEventRevision({ revision }), calendarId, connectionId);
    },
    onError: (error, input, guard) =>
      reconcileMutationFailure(
        error,
        guard ?? rejectReceipt,
        connectionForCalendar(connections, input.calendarId),
      ),
    onSuccess: (event, { calendarId }, guard) => {
      applyWrite(
        event,
        guard ?? rejectReceipt,
        connectionForCalendar(connections, calendarId),
      );
    },
  });
  const fork = useMutation({
    onMutate: captureReceiptGuard,
    mutationFn: async ({
      calendarId,
      eventId,
      expectedRevision,
    }: {
      calendarId: string;
      eventId: string;
      expectedRevision?: number;
    }) => {
      const connectionId = connectionForCalendar(connections, calendarId);
      const revision = await settled({ id: eventId, revision: expectedRevision }, connectionId);
      return forkEvent(eventId, requireEventRevision({ revision }), calendarId, connectionId);
    },
    onError: (error, input, guard) =>
      reconcileMutationFailure(
        error,
        guard ?? rejectReceipt,
        connectionForCalendar(connections, input.calendarId),
      ),
    onSuccess: (event, { calendarId }, guard) => {
      applyWrite(
        event,
        guard ?? rejectReceipt,
        connectionForCalendar(connections, calendarId),
      );
    },
  });
  const attendance = useMutation({
    mutationFn: ({
      calendarId,
      eventId,
      status,
    }: {
      calendarId?: string;
      eventId: string;
      status: AttendanceChoice;
    }) =>
      setAttendance(
        eventId,
        status,
        connectionForCalendar(connections, calendarId),
      ),
    onSuccess: (attendees, { eventId }) => {
      queryClient.setQueryData<Attendee[]>(
        queryKeys.attendees(getServerOrigin(), userId, eventId),
        attendees,
      );
    },
  });

  const scope = useMutation({
    mutationFn: async ({ event, request }: { event: Event; request: EventScopeRequest }) => {
      const connectionId = connectionForEvent(connections, event);
      const expectedRevision = (await settled({ id: event.id, revision: request.expectedRevision }, connectionId))!;
      const receipt = await applyEventScope(event, { ...request, expectedRevision }, connectionId);
      try { await (connectionId ? refreshFederated() : refreshEvents()); }
      catch { throw new EventMutationError("Saved locally. Refresh to load the changed series.", true); }
      return receipt;
    },
    onError: (error, { event }) => reconcileMutationFailure(error, rejectReceipt, connectionForEvent(connections, event)),
  });
  // The person sees a change to an event of this server at once. A change that
  // reaches further, or cannot be compared here, waits for the server.
  const local = (event: Event) => connectionForEvent(connections, event) ? undefined : getEventStore(queryClient, userId);
  return {
    applyEventScope: async (event: Event, request: EventScopeRequest): Promise<void> => {
      if (!local(event)?.scope(event, request)) await scope.mutateAsync({ event, request });
    },
    createEvent: async (event: Event) => local(event)?.create(event) ?? create.mutateAsync(event),
    forkEvent: fork.mutateAsync,
    linkEvent: link.mutateAsync,
    removeEvent: async (event: Event) => local(event)?.remove(event) ?? remove.mutateAsync(event),
    setAttendance: attendance.mutateAsync,
    updateEvent: async (event: Event) => local(event)?.update(event) ?? update.mutateAsync(event),
  };
}
