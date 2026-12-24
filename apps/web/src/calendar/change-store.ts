import {
  createQueue,
  isActive,
  unsaved,
  view,
  type Answer,
  type Document,
  type Fields,
  type Op,
  type Request,
  type State,
} from "@musubi/optimistic";
import { EventMutationError, PRODUCT_VERSION, SESSION_USER_CHANGED_CODE } from "@musubi/types";
import type { QueryClient } from "@tanstack/react-query";
import { needsReload } from "~/api/failed-read";
import { ApiError, ApiResponseError } from "~/api/http";
import { getServerOrigin } from "~/api/query-keys";
import type { WriteAttempt } from "~/api/resources";
import { serverChecksUser } from "~/api/user-check";
import { checkSessionOwner, isSessionOwner } from "~/auth/session-owner";
import { onSessionConfirmed } from "~/auth/session-signal";
import { unsavedNews, type UnsavedTitle } from "./unsaved-news";

/** Did a request fail without a word on whether its change was saved? */
export function isUnanswered(error: unknown) {
  if (error instanceof EventMutationError && error.code === SESSION_USER_CHANGED_CODE) return true;
  if (error instanceof ApiResponseError || error instanceof TypeError || error instanceof DOMException) return true;
  if (!(error instanceof ApiError || error instanceof EventMutationError) || error.status === undefined) return false;
  return error.status >= 500 || [401, 408, 425, 429].includes(error.status);
}

/** Every change that the server does not have, refused ones too. */
const unsavedOps = ({ ops }: State) => ops.filter((op) => op.state !== "accepted");

/**
 * Not known to be saved; the server may have named a time to come back, for
 * everything, or only for this change when one calendar account is busy.
 */
function lost(error: unknown): Answer {
  return {
    retryAt: error instanceof ApiError || error instanceof EventMutationError ? error.retryAt : undefined,
    type: "lost",
    waitsUntil: error instanceof EventMutationError ? error.accountRetryAt : undefined,
  };
}

/** Everything a render needs; replaced as a whole on every change. */
export type ChangeSnapshot = Readonly<{
  /** Something the person must be told that is not about a change in `state`. */
  news: Readonly<{ message: string }> | undefined;
  /** Shown even where a cached answer does not list them yet. */
  held: ReadonlySet<string>;
  /** The last decision of the server was about this version of the app. */
  outdated: boolean;
  state: State;
  /** Ids of refused changes that an earlier attempt may have saved. */
  unsure: ReadonlySet<string>;
}>;

export const idleSnapshot: ChangeSnapshot = {
  news: undefined, held: new Set(), outdated: false, state: { documents: {}, ops: [], paused: false, reconnectedAt: null }, unsure: new Set(),
};

/** What can be changed here: an event or a task. */
export type Item = Readonly<{ id: string; revision?: number; title: string }>;

/** A change that the server did not take, with what is needed to explain it. */
export type Failed<K extends string, T extends Item> = Readonly<{
  item: T;
  kind: K;
  /** Only a newer version of the app can find out. Until then it is not sent again. */
  maybeSaved: boolean;
  op: Op;
}>;

export type Accepted = Extract<Answer, { type: "accepted" }>;

/** One request for a change, and what its failure says about the item. */
export type Attempt = Readonly<{
  /** A failure of this kind of item, or nothing when any request may fail so. */
  read: (error: unknown) => Answer | undefined | Promise<Answer | undefined>;
  save: () => Promise<Accepted>;
}>;

export type Kind<K extends string, T extends Item> = Readonly<{
  attempt: (item: T, op: Op, sent: WriteAttempt) => Attempt;
  document: (item: T, rev: number) => Document;
  /** The code of a refusal that means "this key was used for something else". */
  duplicate: string;
  /** Asks the server for the item again; nothing when it is not there. */
  find: (item: T, request: Request) => Promise<T | null | undefined>;
  forgotten?: (id: string) => void;
  /** The items of one cached answer. */
  itemsOf: (data: unknown) => readonly T[];
  /** Also the word for it in messages. */
  name: K;
  prefix: readonly unknown[];
  reason: (error: unknown, op: Op) => string;
  /** Puts back what was changed for a refused item, and says so in the reason. */
  refused?: (op: Op, reason: string) => Promise<string>;
  /** Read again what a saved change may have altered. */
  refresh: () => void;
  withFields: (item: T, fields: Fields) => T;
}>;

export function revisionOf(item: Item) {
  return item.revision ?? 0;
}

/**
 * The person's unconfirmed changes on this server and account, laid over the
 * cached answers when they are read. The query cache, and with it the copy on
 * disk, only ever holds what the server sent.
 *
 * `left` is how many changes the account before this one did not save here.
 */
export function createChangeStore<K extends string, T extends Item>(queryClient: QueryClient, userId: string, left: number, kind: Kind<K, T>) {
  const origin = getServerOrigin();
  const { prefix } = kind;
  const listeners = new Set<() => void>();
  /** The whole item behind each document; the machine holds only its fields. */
  const items = new Map<string, T>();
  /** `id@revision` -> the revision this queue's own write made of it. */
  const written = new Map<string, number>();
  let stopped = false;
  let untold = left;
  let snapshot: ChangeSnapshot = left
    ? { ...idleSnapshot, news: { message: unsavedNews(left, "You are signed in to another account.") } }
    : idleSnapshot;

  function notifyListeners() {
    for (const listener of listeners) listener();
  }

  function publish(change: Partial<ChangeSnapshot>) {
    if (stopped) return;
    snapshot = { ...snapshot, ...change };
    notifyListeners();
  }

  const queue = createQueue({
    elapsed: () => performance.now(),
    key: () => crypto.randomUUID(),
    madeBy: PRODUCT_VERSION,
    now: () => Date.now(),
    random: Math.random,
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

  function observe(item: T) {
    items.set(item.id, item);
    queue.dispatch({ document: kind.document(item, revisionOf(item)), entity: item.id, type: "observed" });
  }

  /** The newest saved copy this client has. */
  function savedItem(id: string): T | undefined {
    let newest = items.get(id);
    for (const [, data] of queryClient.getQueriesData({ queryKey: prefix })) {
      const found = kind.itemsOf(data).find((item) => item.id === id);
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
   * The saved item a change may go on top of at once. A draft that was opened
   * before someone else's change must be compared by the server instead.
   */
  function ready(item: T): T | undefined {
    if (item.revision === undefined || !navigator.onLine) return undefined;
    const saved = savedItem(item.id);
    if (!saved || latestRevision(item.id, item.revision) !== revisionOf(saved)) return undefined;
    return saved;
  }

  function shown(id: string) {
    return overlayOne(items.get(id)!, snapshot.state)!;
  }

  function create(item: T): T {
    items.set(item.id, item);
    hold(item.id);
    const rejected = queue.dispatch({ entity: item.id, fields: kind.document(item, 0).fields!, type: "create" });
    if (rejected) throw new Error(`This ${kind.name} is already being created.`);
    return shown(item.id);
  }

  function edit(saved: T, patch: Fields): T {
    observe(saved);
    hold(saved.id);
    const rejected = queue.dispatch({ entity: saved.id, patch, type: "edit" });
    if (rejected) throw new Error(`This ${kind.name} is no longer available. Refresh the calendar.`);
    return shown(saved.id);
  }

  function remove(saved: T) {
    observe(saved);
    hold(saved.id);
    const rejected = queue.dispatch({ entity: saved.id, type: "remove" });
    if (rejected) throw new Error(`This ${kind.name} is no longer available.`);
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
    const op = queue.getState().ops.find(({ key }) => key === request.key)!;
    try {
      const allowed = mayBeSent(op.attempts);
      // Waiting for a known answer would put every request off for nothing.
      if (!(typeof allowed === "boolean" ? allowed : await allowed) || stopped) return { type: "lost" };
    } catch (error) {
      return lost(error);
    }
    const item = items.get(request.entity)!;
    const attempt = kind.attempt(item, op, { key: request.key, userId });
    try {
      const answer = await attempt.save();
      if (answer.rev > request.baseRev) written.set(`${request.entity}@${request.baseRev}`, answer.rev);
      tellOutdated(false);
      kind.refresh();
      return answer;
    } catch (error) {
      const outdated = needsReload(error);
      if (!outdated && !isUnanswered(error)) tellOutdated(false);
      const duplicate = error instanceof EventMutationError && error.code === kind.duplicate;
      let answer = await failure(error, op, attempt);
      if (answer.type === "refused" && (op.attempts > 1 || duplicate)) answer = await readAgain(item, op, request, answer);
      // Told only now: until the item was read, nobody knows whether it was saved.
      if (outdated) tellOutdated(true);
      // Nothing may be put back for a change that may be there.
      if (answer.type === "refused" && kind.refused && !snapshot.unsure.has(op.id)) answer = await kind.refused(op, answer.reason).then(
        (reason): Answer => ({ reason, type: "refused" }),
        lost,
      );
      if (answer.type === "conflicted" && !answer.current.fields) tellEditsWentToo(request);
      // A read that works would only restart a write that does not.
      if (answer.type !== "lost") kind.refresh();
      return answer;
    }
  }

  /**
   * An earlier attempt may have been saved although this one is refused: not
   * every server remembers what it saved under a key. The item itself tells,
   * unless the server refuses this version of the app: every repeat would end
   * the same way, so the change is left to the person as one that may be saved.
   */
  async function readAgain(item: T, op: Op, request: Request, refused: Answer): Promise<Answer> {
    let current: T | null | undefined;
    try {
      current = await kind.find(item, request);
    } catch (error) {
      if (isUnanswered(error) || !needsReload(error)) return lost(error);
      publish({ outdated: true, unsure: new Set([...snapshot.unsure, op.id]) });
      return { reason: "It may have been saved. Reload the page to find out.", type: "refused" };
    }
    if (!current) return request.patch ? refused : { current: { fields: null, rev: request.baseRev }, type: "conflicted" };
    if (revisionOf(current) <= request.baseRev) return refused;
    items.set(current.id, current);
    return { current: kind.document(current, revisionOf(current)), type: "conflicted" };
  }

  function tellOutdated(outdated: boolean) {
    if (snapshot.outdated !== outdated) publish({ outdated });
  }

  /** It was gone before the person's own delete and last edits. */
  function tellEditsWentToo(request: Request) {
    const removal = queue.getState().ops.find((op) => op.entity === request.entity && isActive(op) && !op.patch);
    // A repeated delete may only meet its own earlier success.
    if (!removal || (removal.key === request.key && removal.attempts > 1)) return;
    if (!request.patch && !removal.replaced.some(isActive)) return;
    publish({ news: { message: `“${items.get(request.entity)!.title}” is no longer available. Your last changes to it were not saved.` } });
  }

  async function failure(error: unknown, op: Op, attempt: Attempt): Promise<Answer> {
    // Nothing was decided about the change; the session is being read again.
    if (error instanceof EventMutationError && error.code === SESSION_USER_CHANGED_CODE) return { type: "lost" };
    const read = await attempt.read(error);
    if (read) return read;
    // Something new cannot be missing; what it was to be put into is.
    if (error instanceof ApiError && error.status === 404 && !op.creates) {
      return { current: { fields: null, rev: op.baseRev }, type: "conflicted" };
    }
    if (isUnanswered(error)) return lost(error);
    return { reason: kind.reason(error, op), type: "refused" };
  }

  // Every server answer is a chance to settle; an answer also proves that the
  // server is reachable again. The queue still keeps the pause between tries.
  const unsubscribeCache = queryClient.getQueryCache().subscribe(({ query, type, ...event }) => {
    if (type !== "updated" || !("action" in event) || event.action.type !== "success") return;
    if (!prefix.every((part, index) => query.queryKey[index] === part)) return;
    const { documents, ops } = queue.getState();
    const listed = kind.itemsOf(query.state.data);
    for (const item of listed) {
      const known = documents[item.id];
      if (known && revisionOf(item) > known.rev) observe(item);
    }
    if (event.action.manual) return;
    if (ops.some((op) => op.state === "unanswered")) queue.dispatch({ type: "signal" });
    if (Object.keys(documents).length && queryClient.isFetching({ queryKey: prefix }) === 0) release(listed);
  });

  /** Fresh answers list what was saved, so only unsaved items stay held. */
  function release(fresh: readonly T[]) {
    const waiting = new Set(unsaved(queue.getState()).map((op) => op.entity));
    const held = new Set([...snapshot.held].filter((id) => waiting.has(id)));
    if (held.size !== snapshot.held.size) publish({ held });
    forget(fresh);
  }

  /**
   * Let go of items that no change and no older cached answer refers to. An
   * item that was not found but is listed again was only out of reach.
   */
  function forget(fresh: readonly T[]) {
    const { documents, ops } = queue.getState();
    const lists = queryClient.getQueriesData({ queryKey: prefix }).map(([, data]) => kind.itemsOf(data));
    const settled = Object.entries(documents).filter(([id, { fields, rev }]) =>
      !snapshot.held.has(id) && !ops.some((op) => op.entity === id) &&
      ((!fields && fresh.some((item) => item.id === id && revisionOf(item) >= rev)) ||
      !lists.some((list) => list.some((item) => item.id === id && (!fields || revisionOf(item) < rev)))));
    if (settled.length === 0) return;
    queue.dispatch(...settled.map(([entity]) => ({ entity, type: "forget" }) as const));
    for (const [id] of settled) {
      items.delete(id);
      kind.forgotten?.(id);
    }
  }

  const signal = () => {
    if (navigator.onLine) queue.dispatch({ type: "signal" });
  };
  const signalSeen = () => {
    if (document.visibilityState === "visible") signal();
  };
  // Only a network that was lost before starts the pauses anew.
  let wasOffline = !navigator.onLine;
  const wentOffline = () => { wasOffline = true; };
  const cameOnline = () => {
    if (!wasOffline) return signal();
    wasOffline = false;
    queue.dispatch({ type: "reconnected" });
  };
  window.addEventListener("offline", wentOffline);
  window.addEventListener("online", cameOnline);
  document.addEventListener("visibilitychange", signalSeen);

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
    if (navigator.onLine) queue.dispatch({ type: "confirmed" });
  });

  /** Resolves when the server has these changes, rejects when it does not answer. */
  function sent(changes: () => Op[]): Promise<void> {
    return new Promise((resolve, reject) => {
      const check = () => {
        if (stopped) {
          reject(new Error("The session ended before this change was sent."));
          return;
        }
        const ops = changes();
        if (ops.length && !ops.some((op) => op.state === "unanswered")) return;
        listeners.delete(check);
        if (ops.length) reject(new Error(`An earlier change to this ${kind.name} is still waiting for the server.`));
        else resolve();
      };
      listeners.add(check);
      check();
    });
  }

  const unsavedOf = (id: string) => unsaved(queue.getState()).filter((op) => op.entity === id);

  /**
   * A write that waits for the server goes after the changes already on
   * their way. Resolves with the revision it has to name.
   */
  async function settled(id: string, revision: number): Promise<number> {
    await sent(() => unsavedOf(id));
    return latestRevision(id, revision);
  }

  /** Resolves with a new item once the server has it, or with nothing when it was refused. */
  function saved(id: string): Promise<T | undefined> {
    return new Promise((resolve) => {
      const check = () => {
        const op = queue.getState().ops.find((item) => item.entity === id && item.creates);
        if (!stopped && op && isActive(op) && op.state !== "accepted") return;
        listeners.delete(check);
        const item = stopped || (op && !isActive(op)) ? undefined : savedItem(id);
        resolve(item?.revision === undefined ? undefined : item);
      };
      listeners.add(check);
      check();
    });
  }

  /** For a write that only needs the item to exist on the server. */
  const created = (id: string) => sent(() => unsavedOf(id).filter((op) => op.creates));

  /**
   * Nothing more is sent or shown. Returns how many changes were not saved
   * and are not told yet. Listeners hear of it later: the next account's
   * store may be asked for in the middle of a render.
   */
  function stop() {
    const count = untold + unsavedOps(queue.getState()).length;
    stopped = true;
    queue.stop();
    unsubscribeQueue();
    unsubscribeCache();
    window.removeEventListener("offline", wentOffline);
    window.removeEventListener("online", cameOnline);
    document.removeEventListener("visibilitychange", signalSeen);
    unsubscribeSession();
    snapshot = idleSnapshot;
    queueMicrotask(() => {
      notifyListeners();
      listeners.clear();
    });
    return count;
  }

  /** What the person should see instead of a cached list, and what is gone from it. */
  function overlay(list: T[], { held, state }: ChangeSnapshot): { deleted: ReadonlySet<string>; seen: T[] } {
    if (!Object.keys(state.documents).length) return { deleted: new Set(), seen: list };
    const listed = new Set(list.map((item) => item.id));
    const missing = [...held].filter((id) => !listed.has(id)).map((id) => items.get(id)!);
    const deleted = new Set<string>();
    const seen = [...list, ...missing].flatMap((item) => {
      const next = overlayOne(item, state);
      if (!next) deleted.add(item.id);
      return next ?? [];
    });
    return { deleted, seen };
  }

  function overlayOne(item: T, state: State): T | undefined {
    if (!state.documents[item.id]) return item;
    const own = kind.document(item, revisionOf(item));
    const next = view(state, item.id, own)!;
    if (!next.fields) return undefined;
    if (next.rev === own.rev && next.fields === own.fields) return item;
    const newest = items.get(item.id);
    const base = newest && revisionOf(newest) === next.rev ? newest : item;
    return { ...kind.withFields(base, next.fields), revision: next.rev };
  }

  return {
    /** For the store of one kind of item. */
    core: { create, edit, items, overlay, publish, ready, remove, saved: savedItem },
    shared: {
      dismiss: (op: Op) => queue.dispatch({ id: op.id, type: "dismiss" }),
      failed: ({ state, unsure }: ChangeSnapshot): Failed<K, T>[] =>
        state.ops.filter((op) => !isActive(op)).map((op) => ({ item: items.get(op.entity)!, kind: kind.name, maybeSaved: unsure.has(op.id), op })),
      getSnapshot: () => snapshot,
      insist: (op: Op) => queue.dispatch({ id: op.id, type: "insist" }),
      resume: () => queue.dispatch({ type: "resume" }),
      /** Send a refused change again, as a new one. */
      retry: ({ op }: Readonly<{ op: Op }>) => queue.dispatch({ id: op.id, type: "retry" }),
      created,
      saved,
      settled,
      stop,
      /** The titles of what has unsaved changes, as the person sees them. */
      unsavedTitles({ state, unsure }: ChangeSnapshot): UnsavedTitle[] {
        const ops = unsavedOps(state);
        return [...new Set(ops.map((op) => op.entity))].map((id) => {
          const item = items.get(id)!;
          return {
            maybeSaved: ops.some((op) => op.entity === id && unsure.has(op.id)),
            title: (overlayOne(item, state) ?? item).title,
          };
        });
      },
      unsavedCount: () => unsavedOps(queue.getState()).length,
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
    },
  };
}

/**
 * One queue per tab, for the account and server it shows now. Asking for
 * another account ends the one before: its changes cannot be sent under the new
 * session, so the new store says how many were not saved, and not what they were.
 */
export function storePerAccount<S extends { stop: () => number; unsavedCount: () => number }>(create: (queryClient: QueryClient, userId: string, left: number) => S) {
  const stores = new WeakMap<QueryClient, { name: string; store: S }>();
  return {
    /** Never makes a store, so it may be asked while nobody is known to be signed in. */
    count: (queryClient: QueryClient): number => stores.get(queryClient)?.store.unsavedCount() ?? 0,
    get(queryClient: QueryClient, userId: string): S {
      const name = JSON.stringify([getServerOrigin(), userId]);
      const current = stores.get(queryClient);
      if (current?.name === name) return current.store;
      const store = create(queryClient, userId, current?.store.stop() ?? 0);
      stores.set(queryClient, { name, store });
      return store;
    },
    /** The session is over. Returns how many changes were not saved. */
    stop(queryClient: QueryClient): number {
      const count = stores.get(queryClient)?.store.stop() ?? 0;
      stores.delete(queryClient);
      return count;
    },
  };
}
