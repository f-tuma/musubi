import { isActive, type Answer, type Op } from "@musubi/optimistic";
import {
  can,
  EventMutationError,
  type Calendar,
  type Event,
  type EventScopeRequest,
  type EventWriteRequest,
} from "@musubi/types";
import type { QueryClient } from "@tanstack/react-query";
import type { EventsResponse, RemoveEventResponse } from "~/api/contracts";
import { getServerOrigin, queryKeys } from "~/api/query-keys";
import { applyEventScope, createEvent, getEvents, removeEvent, updateEvent, type WriteAttempt } from "~/api/resources";
import { createChangeStore, storePerAccount, type Accepted, type Attempt, type ChangeSnapshot, type Failed } from "./change-store";
import { applyCurrent, applyRemoval, captureReceipt, eventQueryPrefix, upsertEvent } from "./event-cache";
import { eventDocument, eventSpan, eventWrite, isShownWhenNew, shownPatch, shownScopePatch, timeEditOf, withFields } from "@musubi/calendar/event-fields";
import { getEventMutationError } from "./event-permissions";
import { refusedPart, type SeriesSplit } from "./series-split";

/** The new event was saved by an earlier attempt, and has changed or gone since. */
const CREATED_BEFORE = ["event-create-changed", "event-create-no-longer-active"];

export type EventStore = ReturnType<typeof createEventStore>;

export type FailedEvent = Failed<"event", Event>;

/** The person's unconfirmed changes to events. */
function createEventStore(queryClient: QueryClient, userId: string, left: number) {
  const prefix = eventQueryPrefix(userId);
  /** Events whose writes go through the scope endpoint. */
  const scoped = new Set<string>();
  /** New events as they were entered: a repeat has to be the same request, whatever was read in between. */
  const entered = new Map<string, EventWriteRequest>();
  /** The series that a new event is taken out of. */
  const splits = new Map<string, SeriesSplit>();

  const { core, shared } = createChangeStore<"event", Event>(queryClient, userId, left, {
    attempt,
    document: eventDocument,
    duplicate: "event-mutation-duplicate",
    async find(event, { patch }) {
      const { events } = await getEvents(eventSpan(event, patch));
      return events.find((item) => item.id === event.id);
    },
    forgotten(id) {
      scoped.delete(id);
      entered.delete(id);
      splits.delete(id);
    },
    itemsOf: (data) => (data as EventsResponse | undefined)?.events ?? [],
    name: "event",
    prefix,
    reason: (error, op) => getEventMutationError(error, op.creates ? "create" : op.patch ? "update" : "delete").message,
    refused: async (op, reason) => {
      const split = op.creates && splits.get(op.entity);
      return split ? refusedPart(split, reason) : reason;
    },
    refresh: () => void queryClient.invalidateQueries({ queryKey: prefix }),
    withFields,
  });

  function ready(event: Event) {
    const saved = core.ready(event);
    return saved?.isCanceled ? undefined : saved;
  }

  function remove(saved: Event): RemoveEventResponse {
    core.remove(saved);
    return { calendars: [], id: saved.id, removed: true, revision: saved.revision };
  }

  /** Without edit rights in every calendar, deleting only takes it out of some. */
  function deletesWhole(event: Event) {
    const calendars = queryClient.getQueryData<Calendar[]>(queryKeys.calendars(getServerOrigin(), userId)) ?? [];
    return event.calendars.every((id) => can(calendars.find((calendar) => calendar.id === id)?.role, "editEvents"));
  }

  function attempt(event: Event, op: Op, sent: WriteAttempt): Attempt {
    const guard = captureReceipt(queryClient, userId);

    function accept(saved: Event): Accepted {
      const rev = saved.revision ?? op.baseRev;
      upsertEvent(queryClient, userId, saved, guard);
      core.items.set(saved.id, saved);
      return { document: eventDocument(saved, rev), rev, type: "accepted" };
    }

    async function sendCreation() {
      const split = splits.get(event.id);
      if (split) await split.cut();
      return accept(await createEvent(withFields(entered.get(event.id)!, op.patch!), undefined, sent));
    }

    async function sendScope(change: object) {
      const outcome = await applyEventScope(event, {
        ...change, expectedRevision: op.baseRev, operationID: op.key, scope: "series",
      } as EventScopeRequest, undefined, sent);
      const row = [...outcome.events, ...outcome.deleted].find((item) => item.id === event.id);
      return row?.revision ?? op.baseRev;
    }

    async function sendEdit(): Promise<Accepted> {
      if (scoped.has(event.id)) return { rev: await sendScope({ action: "update", patch: op.patch }), type: "accepted" };
      // The machine keeps what the person saw; one key always gives one body.
      return accept(await updateEvent(eventWrite(event, op.was, op.patch!, op.baseRev), undefined, sent));
    }

    async function sendRemoval(): Promise<Accepted> {
      if (scoped.has(event.id)) {
        const rev = await sendScope({ action: "delete" });
        return { document: { fields: null, rev }, rev, type: "accepted" };
      }
      const result = await removeEvent({ ...event, revision: op.baseRev }, undefined, sent);
      if (!result.removed && result.event) return accept(result.event);
      applyRemoval(queryClient, userId, event, result, guard);
      const rev = result.revision ?? op.baseRev;
      return { document: { fields: null, rev }, rev, type: "accepted" };
    }

    function read(error: unknown): Answer | undefined {
      if (!(error instanceof EventMutationError)) return undefined;
      const current = error.current?.id === event.id ? error.current : undefined;
      const document = current && eventDocument(current, current.revision ?? op.baseRev);
      if (current) {
        applyCurrent(queryClient, userId, current, guard);
        // The last live copy is what a deleted event can be created from again.
        if (!current.deletedAt) core.items.set(current.id, current);
      }
      if (op.creates && CREATED_BEFORE.includes(error.code!)) {
        const rev = document?.rev ?? op.baseRev + 1;
        return { document: document ?? { fields: null, rev }, rev, type: "accepted" };
      }
      if (error.localCommitted) {
        core.publish({ news: { message: error.message } });
        if (error.code === "event-mutation-no-longer-active") {
          const rev = op.baseRev + 1;
          return { document: { fields: null, rev }, rev, type: "accepted" };
        }
        // Asking again with the same key returns the saved change.
        return document ? { document, rev: document.rev, type: "accepted" } : { type: "lost" };
      }
      return document && { current: document, type: "conflicted" };
    }

    if (!op.patch) return { read, save: sendRemoval };
    return { read, save: op.creates ? sendCreation : sendEdit };
  }

  return {
    ...shared,
    /** Shows the new event now, or returns nothing when the server must go first. */
    create(event: EventWriteRequest): Event | undefined {
      if (!navigator.onLine || !isShownWhenNew(event) || core.saved(event.id)) return undefined;
      entered.set(event.id, event);
      return core.create(event);
    },
    /** Shows a part of a series as its own event; the series keeps it if this one is refused. */
    createPart(part: EventWriteRequest, split: SeriesSplit): Event {
      entered.set(part.id, part);
      splits.set(part.id, split);
      return core.create(part);
    },
    /** What the person should see instead of a cached list. */
    overlay(list: Event[], snapshot: ChangeSnapshot): Event[] {
      const { deleted, seen: items } = core.overlay(list, snapshot);
      const cut = snapshot.state.ops.flatMap((op) =>
        (op.creates && isActive(op) && op.state !== "accepted" && splits.get(op.entity)) || []);
      // The part is on screen as its own event, whatever the series says by now.
      const seen = cut.length === 0 ? items : items.map((event) => {
        const split = cut.find(({ master, whole }) => master.id === event.id && event.recurrence === whole);
        return split ? { ...event, recurrence: split.rule } : event;
      });
      if (!deleted.size) return seen;
      // Exceptions of a series have no meaning without it.
      return seen.filter((event) => !event.seriesID || !deleted.has(event.seriesID));
    },
    /** A new event with the content of one that someone else deleted. */
    recreated({ item, op }: FailedEvent): EventWriteRequest {
      const copy = { ...withFields(item, { ...op.was, ...op.patch }), id: crypto.randomUUID(), revision: undefined };
      const timeEdit = timeEditOf(copy);
      return timeEdit ? { ...copy, timeEdit } : copy;
    },
    /** Shows the deletion now, or returns nothing when the server must go first. */
    remove(event: Event): RemoveEventResponse | undefined {
      const saved = ready(event);
      if (!saved || saved.seriesID || !deletesWhole(saved)) return undefined;
      scoped.delete(saved.id);
      return remove(saved);
    },
    /** Shows a request to the scope endpoint now, or returns false. */
    scope(event: Event, request: EventScopeRequest) {
      const saved = ready(event);
      if (!saved || saved.seriesID || request.expectedRevision !== event.revision) return false;
      const patch = shownScopePatch(request);
      if (!patch && !(request.action === "delete" && request.scope === "series" && deletesWhole(saved))) return false;
      scoped.add(saved.id);
      if (patch) core.edit(saved, patch);
      else remove(saved);
      return true;
    },
    /** Shows the edit now, or returns nothing when the server must go first. */
    update(event: Event): Event | undefined {
      const saved = ready(event);
      const patch = saved && shownPatch(saved, event);
      if (!patch) return undefined;
      scoped.delete(saved.id);
      return core.edit(saved, patch);
    },
  };
}

const stores = storePerAccount(createEventStore);
export const getEventStore = stores.get;
export const stopEventStore = stores.stop;
export const countUnsavedEvents = stores.count;
