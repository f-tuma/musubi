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
import { isUnanswered } from "./change-store";
import { getEventStore } from "./event-store";
import { getEventMutationError } from "./event-permissions";
import { createSeriesSplit, refusedPart, type SavedSplit, type SplitRequest } from "./series-split";
import { useFederatedWorkspace } from "./federated-workspace";
import {
  connectionForCalendar,
  connectionForEvent,
  federatedConnectionMap,
} from "./federation-routing";

/** `saved` tells of both writes; it rejects only when `again` can finish them. */
export type SplitOutcome = Readonly<{ saved: Promise<SavedSplit | undefined> }>;

/** The part of a series on another server is not confirmed yet. */
export class SplitUnconfirmedError extends Error {
  constructor(title: string, readonly again: () => Promise<SavedSplit>) {
    super(`“${title}” is not saved yet. The server did not answer.`);
  }
}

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

  /**
   * Resolves when the series is cut or the answer to that is still awaited, and
   * rejects when it was refused: nothing has changed then.
   */
  async function splitSeries(request: SplitRequest): Promise<SplitOutcome> {
    const { part } = request;
    const connectionId = connectionForEvent(connections, request.master);
    const master = { ...request.master, revision: await settled(request.master, connectionId) };
    const split = createSeriesSplit({ ...request, master }, async (event, key) => {
      const guard = captureReceiptGuard();
      try {
        const saved = await updateEvent(event, connectionId, { key, userId });
        applyWrite(saved, guard, connectionId);
        return saved;
      } catch (error) {
        // A read that works would only restart a write that got no answer.
        const current = error instanceof EventMutationError && error.current;
        if (connectionId || current || !isUnanswered(error)) reconcileMutationFailure(error, guard, connectionId);
        throw error;
      }
    });
    const cut = split.cut();
    if (!connectionId) {
      await cut.catch((error: unknown) => {
        if (!isUnanswered(error)) throw error;
      });
      const store = getEventStore(queryClient, userId);
      store.createPart(part, split);
      return { saved: store.saved(part.id).then((saved) => saved && { master: split.master, part: saved }) };
    }
    const finish = async (first = split.cut()): Promise<SavedSplit> => {
      try {
        await first;
        return { master: split.master, part: await create.mutateAsync(part) };
      } catch (error) {
        if (isUnanswered(error)) throw new SplitUnconfirmedError(part.title, () => finish());
        const { message } = getEventMutationError(error, "create");
        const reason = await refusedPart(split, message).catch(() => {
          throw new SplitUnconfirmedError(part.title, () => finish());
        });
        // Nothing was changed, so the server's own words are the whole story.
        throw reason === message ? error : new EventMutationError(reason, false);
      }
    };
    const saved = finish(cut);
    try {
      await saved;
    } catch (error) {
      if (!(error instanceof SplitUnconfirmedError)) throw error;
    }
    return { saved };
  }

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
    splitSeries,
    updateEvent: async (event: Event) => local(event)?.update(event) ?? update.mutateAsync(event),
  };
}
