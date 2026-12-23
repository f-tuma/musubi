import {
  createQueue,
  isActive,
  unsaved,
  view,
  type Answer,
  type Document,
  type Op,
  type Request,
  type State,
} from "@musubi/optimistic";
import {
  can,
  EventMutationError,
  SESSION_USER_CHANGED_CODE,
  type Calendar,
  type Event,
  type EventScopeRequest,
  type EventWriteRequest,
} from "@musubi/types";
import type { QueryClient } from "@tanstack/react-query";
import type { EventsResponse, RemoveEventResponse } from "~/api/contracts";
import { ApiError, ApiResponseError } from "~/api/http";
import { getServerOrigin, queryKeys } from "~/api/query-keys";
import { applyEventScope, getEvents, removeEvent, updateEvent } from "~/api/resources";
import { serverChecksUser } from "~/api/user-check";
import { checkSessionOwner, isSessionOwner } from "~/auth/session-owner";
import { onSessionConfirmed } from "~/auth/session-signal";
import { applyCurrent, applyRemoval, captureReceipt, eventQueryPrefix, upsertEvent } from "./event-cache";
import { eventDocument, eventSpan, eventWrite, shownPatch, shownScopePatch, timeEditOf, withFields } from "./event-fields";
import { getEventMutationError } from "./event-permissions";
import { unsavedNews } from "./unsaved-news";

/** Everything a render needs; replaced as a whole on every change. */
export type EventStoreSnapshot = Readonly<{
  /** Something the person must be told that is not about a change in `state`. */
  news: Readonly<{ message: string }> | undefined;
  /** Shown even where a cached answer does not list them yet. */
  held: ReadonlySet<string>;
  state: State;
}>;

/** A change that the server did not take, with what is needed to explain it. */
export type FailedChange = Readonly<{ event: Event; op: Op }>;

export type EventStore = ReturnType<typeof createEventStore>;

const idle: EventStoreSnapshot = { news: undefined, held: new Set(), state: { documents: {}, ops: [], paused: false } };

function revisionOf(event: Event) {
  return event.revision ?? 0;
}

/**
 * The person's unconfirmed event changes on this server and account, laid over
 * the cached answers when they are read. The query cache, and with it the copy
 * on disk, only ever holds what the server sent.
 *
 * `left` is how many changes the account before this one did not save here.
 */
function createEventStore(queryClient: QueryClient, userId: string, left: number) {
  const origin = getServerOrigin();
  const prefix = eventQueryPrefix(userId);
  const listeners = new Set<() => void>();
  /** The whole event behind each document; the machine holds only its fields. */
  const events = new Map<string, Event>();
  /** Events whose writes go through the scope endpoint. */
  const scoped = new Set<string>();
  /** `id@revision` -> the revision this queue's own write made of it. */
  const written = new Map<string, number>();
  let stopped = false;
  let untold = left;
  let snapshot: EventStoreSnapshot = left
    ? { ...idle, news: { message: unsavedNews(left, "You are signed in to another account.") } }
    : idle;

  function notifyListeners() {
    for (const listener of listeners) listener();
  }

  function publish(change: Partial<EventStoreSnapshot>) {
    if (stopped) return;
    snapshot = { ...snapshot, ...change };
    notifyListeners();
  }

  const queue = createQueue({
    key: () => crypto.randomUUID(),
    now: Date.now,
    report: (error) => console.error(error),
    send,
    wake(at, run) {
      const timer = setTimeout(run, Math.max(0, at - Date.now()));
      return () => clearTimeout(timer);
    },
  });
  const unsubscribeQueue = queue.subscribe(() => publish({ state: queue.getState() }));

  function hold(id: string) {
    if (!snapshot.held.has(id)) publish({ held: new Set([...snapshot.held, id]) });
  }

  function observe(event: Event) {
    events.set(event.id, event);
    queue.dispatch({ document: eventDocument(event, revisionOf(event)), entity: event.id, type: "observed" });
  }

  /** The newest saved copy this client has. */
  function savedEvent(id: string): Event | undefined {
    let newest = events.get(id);
    for (const [, data] of queryClient.getQueriesData<EventsResponse>({ queryKey: prefix })) {
      const found = data?.events.find((event) => event.id === id);
      if (found && (!newest || revisionOf(found) > revisionOf(newest))) newest = found;
    }
    return newest;
  }

  /** Follow this queue's own writes; someone else's change ends the chain. */
  function latestRevision(id: string, revision: number) {
    let latest = revision;
    for (let next = written.get(`${id}@${latest}`); next !== undefined; next = written.get(`${id}@${latest}`)) latest = next;
    return latest;
  }

  /**
   * The saved event a change may go on top of at once. A draft that was opened
   * before someone else's change must be compared by the server instead.
   */
  function ready(event: Event) {
    if (event.revision === undefined || !navigator.onLine) return undefined;
    const saved = savedEvent(event.id);
    if (!saved || saved.isCanceled || latestRevision(event.id, event.revision) !== revisionOf(saved)) return undefined;
    return saved;
  }

  function shown(id: string) {
    return overlayOne(events.get(id)!, snapshot.state)!;
  }

  function edit(saved: Event, patch: Record<string, unknown>) {
    observe(saved);
    hold(saved.id);
    const rejected = queue.dispatch({ entity: saved.id, patch, type: "edit" });
    if (rejected) throw new Error("This event was deleted. Refresh the calendar.");
    return shown(saved.id);
  }

  function remove(saved: Event): RemoveEventResponse {
    observe(saved);
    hold(saved.id);
    const rejected = queue.dispatch({ entity: saved.id, type: "remove" });
    if (rejected) throw new Error("This event is already deleted.");
    return { calendars: [], id: saved.id, removed: true, revision: saved.revision };
  }

  /** Without edit rights in every calendar, deleting only takes it out of some. */
  function deletesWhole(event: Event) {
    const calendars = queryClient.getQueryData<Calendar[]>(queryKeys.calendars(origin, userId)) ?? [];
    return event.calendars.every((id) => can(calendars.find((calendar) => calendar.id === id)?.role, "editEvents"));
  }

  /**
   * A change belongs to the account and server it was made for. A server that
   * does not check the account is asked whose session it is; before a repeat
   * always, because losing the answer may have been the end of the session.
   */
  function mayBeSent(attempts: number): boolean | Promise<boolean> {
    if (getServerOrigin() !== origin) return false;
    if (serverChecksUser() || (attempts === 1 && isSessionOwner(userId))) return true;
    return checkSessionOwner(userId);
  }

  async function send(request: Request): Promise<Answer> {
    const { attempts } = opOf(request);
    const allowed = mayBeSent(attempts);
    // Waiting for a known answer would put every request off for nothing.
    if (!(typeof allowed === "boolean" ? allowed : await allowed) || stopped) return { type: "lost" };
    const guard = captureReceipt(queryClient, userId);
    const event = events.get(request.entity)!;
    try {
      const answer = request.patch
        ? await sendEdit(event, request, guard)
        : await sendRemoval(event, request, guard);
      if (answer.rev > request.baseRev) written.set(`${request.entity}@${request.baseRev}`, answer.rev);
      refresh();
      return answer;
    } catch (error) {
      const duplicate = error instanceof EventMutationError && error.code === "event-mutation-duplicate";
      let answer = failure(error, request, guard);
      if (answer.type === "refused" && (attempts > 1 || duplicate)) answer = await readAgain(event, request, answer);
      if (answer.type === "conflicted" && !answer.current.fields) tellEditsWentToo(request);
      // A read that works would only restart a write that does not.
      if (answer.type !== "lost") refresh();
      return answer;
    }
  }

  function refresh() {
    void queryClient.invalidateQueries({ queryKey: prefix });
  }

  function opOf({ key }: Request) {
    return queue.getState().ops.find((op) => op.key === key)!;
  }

  /**
   * An earlier attempt may have been saved although this one is refused: not
   * every server remembers what it saved under a key. The event itself tells.
   */
  async function readAgain(event: Event, request: Request, refused: Answer): Promise<Answer> {
    let current: Event | undefined;
    try {
      const { events: list } = await getEvents(eventSpan(event, request.patch));
      current = list.find((item) => item.id === request.entity);
    } catch {
      return { type: "lost" };
    }
    if (!current) return request.patch ? refused : { current: { fields: null, rev: request.baseRev }, type: "conflicted" };
    if (revisionOf(current) <= request.baseRev) return refused;
    events.set(current.id, current);
    return { current: eventDocument(current, revisionOf(current)), type: "conflicted" };
  }

  /** Someone else deleted it before the person's own delete and last edits. */
  function tellEditsWentToo(request: Request) {
    const removal = queue.getState().ops.find((op) => op.entity === request.entity && isActive(op) && !op.patch);
    // A repeated delete may only meet its own earlier success.
    if (!removal || (removal.key === request.key && removal.attempts > 1)) return;
    if (!request.patch && !removal.replaced.some(isActive)) return;
    publish({ news: { message: `“${events.get(request.entity)!.title}” was already deleted elsewhere. Your last changes to it were not saved.` } });
  }

  function attemptOf({ key }: Request) {
    return { key, userId };
  }

  type Accepted = Extract<Answer, { type: "accepted" }>;
  type Guard = ReturnType<typeof captureReceipt>;

  async function sendScope(event: Event, request: Request, change: object) {
    const outcome = await applyEventScope(event, {
      ...change, expectedRevision: request.baseRev, operationID: request.key, scope: "series",
    } as EventScopeRequest, undefined, attemptOf(request));
    const row = [...outcome.events, ...outcome.deleted].find((item) => item.id === event.id);
    return row?.revision ?? request.baseRev;
  }

  async function sendEdit(event: Event, request: Request, guard: Guard): Promise<Accepted> {
    // The machine keeps what the person saw; one key always gives one body.
    const { was } = opOf(request);
    if (scoped.has(event.id)) {
      return { rev: await sendScope(event, request, { action: "update", patch: request.patch }), type: "accepted" };
    }
    const saved = await updateEvent(eventWrite(event, was, request.patch!, request.baseRev), undefined, attemptOf(request));
    return accept(saved, request.baseRev, guard);
  }

  async function sendRemoval(event: Event, request: Request, guard: Guard): Promise<Accepted> {
    if (scoped.has(event.id)) {
      const rev = await sendScope(event, request, { action: "delete" });
      return { document: { fields: null, rev }, rev, type: "accepted" };
    }
    const result = await removeEvent({ ...event, revision: request.baseRev }, undefined, attemptOf(request));
    if (!result.removed && result.event) return accept(result.event, request.baseRev, guard);
    applyRemoval(queryClient, userId, event, result, guard);
    const rev = result.revision ?? request.baseRev;
    return { document: { fields: null, rev }, rev, type: "accepted" };
  }

  function accept(saved: Event, baseRev: number, guard: Guard): Accepted {
    const rev = saved.revision ?? baseRev;
    upsertEvent(queryClient, userId, saved, guard);
    events.set(saved.id, saved);
    return { document: eventDocument(saved, rev), rev, type: "accepted" };
  }

  function failure(error: unknown, request: Request, guard: Guard): Answer {
    if (error instanceof EventMutationError) {
      // Nothing was decided about the change; the session is being read again.
      if (error.code === SESSION_USER_CHANGED_CODE) return { type: "lost" };
      const current = error.current?.id === request.entity ? error.current : undefined;
      const document: Document | undefined = current && eventDocument(current, current.revision ?? request.baseRev);
      if (current) {
        applyCurrent(queryClient, userId, current, guard);
        // The last live copy is what a deleted event can be created from again.
        if (!current.deletedAt) events.set(current.id, current);
      }
      if (error.localCommitted) {
        publish({ news: { message: error.message } });
        if (error.code === "event-mutation-no-longer-active") {
          const rev = request.baseRev + 1;
          return { document: { fields: null, rev }, rev, type: "accepted" };
        }
        // Asking again with the same key returns the saved change.
        return document ? { document, rev: document.rev, type: "accepted" } : { type: "lost" };
      }
      if (document) return { current: document, type: "conflicted" };
    }
    if (error instanceof ApiError && error.status === 404) {
      return { current: { fields: null, rev: request.baseRev }, type: "conflicted" };
    }
    if (error instanceof ApiResponseError || error instanceof TypeError || error instanceof DOMException) return { type: "lost" };
    if (error instanceof ApiError || error instanceof EventMutationError) {
      const { retryAt, status } = error;
      if (status !== undefined && (status >= 500 || [401, 408, 425, 429].includes(status))) return { retryAt, type: "lost" };
    }
    return { reason: getEventMutationError(error, request.patch ? "update" : "delete").message, type: "refused" };
  }

  // Every server answer is a chance to settle; an answer also proves that the
  // server is reachable again. A pause the server asked for still runs its time.
  const unsubscribeCache = queryClient.getQueryCache().subscribe(({ query, type, ...event }) => {
    if (type !== "updated" || !("action" in event) || event.action.type !== "success") return;
    if (!prefix.every((part, index) => query.queryKey[index] === part)) return;
    const { documents, ops, paused } = queue.getState();
    for (const item of (query.state.data as EventsResponse | undefined)?.events ?? []) {
      const known = documents[item.id];
      if (known && revisionOf(item) > known.rev) observe(item);
    }
    if (event.action.manual) return;
    if (!paused && ops.some((op) => op.state === "unanswered")) queue.dispatch({ type: "resume" });
    if (Object.keys(documents).length && queryClient.isFetching({ queryKey: prefix }) === 0) release((query.state.data as EventsResponse).events);
  });

  /** Fresh answers list what was saved, so only unsaved events stay held. */
  function release(fresh: Event[]) {
    const waiting = new Set(unsaved(queue.getState()).map((op) => op.entity));
    const held = new Set([...snapshot.held].filter((id) => waiting.has(id)));
    if (held.size !== snapshot.held.size) publish({ held });
    forget(fresh);
  }

  /**
   * Let go of events that no change and no older cached answer refers to. An
   * event that was not found but is listed again was only out of reach.
   */
  function forget(fresh: Event[]) {
    const { documents, ops } = queue.getState();
    const lists = queryClient.getQueriesData<EventsResponse>({ queryKey: prefix }).flatMap(([, data]) => data ? [data.events] : []);
    const settled = Object.entries(documents).filter(([id, { fields, rev }]) =>
      !snapshot.held.has(id) && !ops.some((op) => op.entity === id) &&
      ((!fields && fresh.some((event) => event.id === id && revisionOf(event) >= rev)) ||
      !lists.some((list) => list.some((event) => event.id === id && (!fields || revisionOf(event) < rev)))));
    if (settled.length === 0) return;
    queue.dispatch(...settled.map(([entity]) => ({ entity, type: "forget" }) as const));
    for (const [id] of settled) {
      events.delete(id);
      scoped.delete(id);
    }
  }

  // Coming back to the tab says nothing about a server that asked for time.
  const resume = () => {
    if (!queue.getState().paused && navigator.onLine) queue.dispatch({ type: "resume" });
  };
  const resumeSeen = () => {
    if (document.visibilityState === "visible") resume();
  };
  window.addEventListener("online", resume);
  document.addEventListener("visibilitychange", resumeSeen);

  /** Sent once more because the session was confirmed right after a refusal. */
  const askedAgain = new Set<string>();
  // The person is signed in again. A server that says so and refuses the
  // change all the same is not asked in a circle: once for each change, until
  // a check got no answer in between.
  const unsubscribeSession = onSessionConfirmed((owner, wasUnknown) => {
    if (owner !== userId) return;
    if (wasUnknown) askedAgain.clear();
    const waiting = queue.getState().ops.filter((op) => op.state === "unanswered" && !askedAgain.has(op.key));
    if (waiting.length === 0) return;
    for (const { key } of waiting) askedAgain.add(key);
    resume();
  });

  return {
    dismiss: (op: Op) => queue.dispatch({ id: op.id, type: "dismiss" }),
    getSnapshot: () => snapshot,
    insist: (op: Op) => queue.dispatch({ id: op.id, type: "insist" }),
    failed: ({ state }: EventStoreSnapshot): FailedChange[] =>
      state.ops.filter((op) => !isActive(op)).map((op) => ({ event: events.get(op.entity)!, op })),
    /** A new event with the content of one that someone else deleted. */
    recreated({ event, op }: FailedChange): EventWriteRequest {
      const copy = { ...withFields(event, { ...op.was, ...op.patch }), id: crypto.randomUUID(), revision: undefined };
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
    resume: () => queue.dispatch({ type: "resume" }),
    /** Send a refused change again, as a new one. */
    retry: ({ op }: FailedChange) => queue.dispatch({ id: op.id, type: "retry" }),
    /** Shows a request to the scope endpoint now, or returns false. */
    scope(event: Event, request: EventScopeRequest) {
      const saved = ready(event);
      if (!saved || saved.seriesID || request.expectedRevision !== event.revision) return false;
      const patch = shownScopePatch(request);
      if (!patch && !(request.action === "delete" && request.scope === "series" && deletesWhole(saved))) return false;
      scoped.add(saved.id);
      if (patch) edit(saved, patch);
      else remove(saved);
      return true;
    },
    /**
     * A write that waits for the server goes after the changes already on
     * their way. Resolves with the revision it has to name.
     */
    async settled(id: string, revision: number): Promise<number> {
      const open = () => unsaved(queue.getState()).filter((op) => op.entity === id);
      await new Promise<void>((resolve, reject) => {
        const check = () => {
          if (stopped) {
            reject(new Error("The session ended before this change was sent."));
            return;
          }
          const ops = open();
          if (ops.length && !ops.some((op) => op.state === "unanswered")) return;
          listeners.delete(check);
          if (ops.length) reject(new Error("An earlier change to this event is still waiting for the server."));
          else resolve();
        };
        listeners.add(check);
        check();
      });
      return latestRevision(id, revision);
    },
    /**
     * Nothing more is sent or shown. Returns how many changes were not saved
     * and are not told yet. Listeners hear of it later: the next account's
     * store may be asked for in the middle of a render.
     */
    stop() {
      const { ops } = queue.getState();
      const count = untold + ops.filter((op) => op.state !== "accepted").length;
      stopped = true;
      queue.stop();
      unsubscribeQueue();
      unsubscribeCache();
      window.removeEventListener("online", resume);
      document.removeEventListener("visibilitychange", resumeSeen);
      unsubscribeSession();
      snapshot = idle;
      queueMicrotask(() => {
        notifyListeners();
        listeners.clear();
      });
      return count;
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    /** The person has seen the news. */
    told() {
      untold = 0;
      if (snapshot.news) publish({ news: undefined });
    },
    /** Shows the edit now, or returns nothing when the server must go first. */
    update(event: Event): Event | undefined {
      const saved = ready(event);
      const patch = saved && shownPatch(saved, event);
      if (!patch) return undefined;
      scoped.delete(saved.id);
      return edit(saved, patch);
    },
    /** What the person should see instead of a cached list. */
    overlay(list: Event[], { held, state }: EventStoreSnapshot): Event[] {
      if (!Object.keys(state.documents).length) return list;
      const listed = new Set(list.map((event) => event.id));
      const missing = [...held].filter((id) => !listed.has(id)).map((id) => events.get(id)!);
      const deleted = new Set<string>();
      const seen = [...list, ...missing].flatMap((event) => {
        const next = overlayOne(event, state);
        if (!next) deleted.add(event.id);
        return next ?? [];
      });
      // Exceptions of a series have no meaning without it.
      return seen.filter((event) => !event.seriesID || !deleted.has(event.seriesID));
    },
  };

  function overlayOne(event: Event, state: State): Event | undefined {
    if (!state.documents[event.id]) return event;
    const own = eventDocument(event, revisionOf(event));
    const next = view(state, event.id, own)!;
    if (!next.fields) return undefined;
    if (next.rev === own.rev && next.fields === own.fields) return event;
    const newest = events.get(event.id);
    const base = newest && revisionOf(newest) === next.rev ? newest : event;
    return { ...withFields(base, next.fields), revision: next.rev };
  }
}

const stores = new WeakMap<QueryClient, { name: string; store: EventStore }>();

/**
 * One queue per tab, for the account and server it shows now. Asking for
 * another account ends the one before: its changes cannot be sent under the new
 * session, so the new store says how many were not saved, and not what they were.
 */
export function getEventStore(queryClient: QueryClient, userId: string): EventStore {
  const name = JSON.stringify([getServerOrigin(), userId]);
  const current = stores.get(queryClient);
  if (current?.name === name) return current.store;
  const store = createEventStore(queryClient, userId, current?.store.stop() ?? 0);
  stores.set(queryClient, { name, store });
  return store;
}

/** The session is over. Returns how many changes were not saved. */
export function stopEventStore(queryClient: QueryClient): number {
  const count = stores.get(queryClient)?.store.stop() ?? 0;
  stores.delete(queryClient);
  return count;
}

export const emptyEventStoreSnapshot = idle;
