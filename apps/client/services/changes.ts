import { counted } from "@musubi/calendar/text";
import {
  createQueue, isActive,
  type Answer, type Document, type Fields, type Op, type Request, type State,
} from "@musubi/optimistic";
import { EventMutationError, SESSION_USER_CHANGED_CODE } from "@musubi/types";
import { uuidv7 } from "uuidv7";
import { createStore } from "zustand/vanilla";
import { isUnanswered, statusOf, userFacingError } from "@/lib/network";

/** What can be changed here: an event or a task. */
export type Item = { id: string; revision?: number; title: string };

/** What one attempt of a change says about itself, the same at every repeat. */
export type Sent = Readonly<{ key: string; userId: string | undefined }>;

export type Accepted = Extract<Answer, { type: "accepted" }>;

/** `note`: saved, but not as the person expects, and what they should know. */
export type Verdict = Readonly<{ answer: Answer; note?: string }>;

/** One request for a change, and what its failure says about the item. */
export type Attempt = Readonly<{
  /** Nothing when any request may fail this way. */
  read: (error: unknown) => Promise<Verdict | undefined>;
  save: () => Promise<Accepted>;
}>;

/** A change that the server did not take, with what is needed to explain it. */
export type Failed<T extends Item> = Readonly<{ item: T; op: Op }>;

export type Kind<T extends Item, C> = Readonly<{
  /** Called once for a key, so that a repeat is the same request. */
  attempt: (item: T, op: Op, sent: Sent, context: C) => Attempt;
  document: (item: T, rev: number) => Document;
  /** The code of a refusal that means "this key was used for something else". */
  duplicate: string;
  /** False when the seen copy may not be written back at all. */
  comparable?: (seen: T, saved: T) => boolean;
  /** Asks the server for the item again; nothing when it is not there. */
  find: (item: T, context: C) => Promise<T | null | undefined>;
  /** Also the word for it in messages. */
  name: "event" | "task";
  /** The newest saved copy on this phone. */
  saved: (id: string) => T | undefined;
  /** Shows a short message when no editor is open to show it. */
  tell: (message: string) => void;
  withFields: (item: T, fields: Fields) => T;
}>;

/** Why a change is not saved, in words for the person. */
export class ChangeError extends Error {
  /** `listed`: the list of unsaved changes says it too. */
  constructor(message: string, readonly state: "failed" | "waiting", readonly listed = false) {
    super(message);
    this.name = "ChangeError";
  }
}

export const changeCount = (count: number) => counted(count, "change");

/** What a refusal without words of its own means. */
const refusalOf = (op: Op) => (op.patch ? "The server did not accept this change." : "The server did not accept the deletion.");

export function reasonOf(op: Op) {
  if (op.state === "gone") return "No longer available.";
  if (op.state === "refused") return op.reason ?? refusalOf(op);
  return op.patch ? "Also changed elsewhere." : "Changed elsewhere before it was deleted.";
}

/** The first repeat is automatic and quick; after it the person is told. */
const QUIET_ATTEMPTS = 2;

const isPending = (op: Op) => isActive(op) && op.state !== "accepted";
const revisionOf = (item: Item) => item.revision ?? 0;

type Account = Readonly<{ email: string; id: string; userId: string }>;

/** Whose the changes are. They outlive an expired session, but never go to somebody else. */
let account: Account | undefined;
/** Nothing is sent while nobody is signed in. */
let signedIn = false;
/** Counts the ends of sign-ins: an answer from before one is not taken in. */
let signIns = 0;

/** `asked`: a request for it went out, so the server may have it. */
type Unsaved = Readonly<{ asked: boolean; sendable: boolean; title: string }>;

const queues = new Set<{ end: () => void; resume: () => void; sent: () => Promise<void>; unsaved: () => Unsaved[] }>();

/**
 * The person's unconfirmed changes to one kind of item, kept in memory only.
 * The stores hold what the server sent; `apply` lays these changes over it.
 */
export function createChanges<T extends Item, C>(kind: Kind<T, C>) {
  type Session = {
    attempts: Map<string, Attempt>;
    context: C | undefined;
    /** Failures that an open editor shows itself. */
    editors: Set<string>;
    /** The whole item behind each document; the machine holds only its fields. */
    items: Map<string, T>;
    /** `op.id` -> what its editor has to say although the change is saved. */
    notes: Map<string, string>;
    queue: ReturnType<typeof createQueue>;
    /** `id` -> the foreign revision the person was told about. */
    told: Map<string, number>;
    /** `id@revision` -> the revision an own write made of it. */
    written: Map<string, number>;
  };

  let session = open();
  const store = createStore<{ state: State }>(() => ({ state: session.queue.getState() }));

  function open(): Session {
    const queue = createQueue({
      key: uuidv7,
      now: Date.now,
      report: (error) => console.error(error),
      send: (request) => send(opened, request),
      wake(at, run) {
        const timer = setTimeout(run, Math.max(0, at - Date.now()));
        return () => clearTimeout(timer);
      },
    });
    const opened: Session = {
      attempts: new Map(), context: undefined, editors: new Set(), items: new Map(), notes: new Map(), queue, told: new Map(), written: new Map(),
    };
    queue.subscribe(() => {
      if (opened !== session) return;
      const state = queue.getState();
      for (const key of opened.attempts.keys()) if (!state.ops.some((op) => op.key === key)) opened.attempts.delete(key);
      store.setState({ state });
    });
    return opened;
  }

  /** Follow this phone's own writes; someone else's change ends the chain. */
  function latestRevision(id: string, revision: number) {
    let latest = revision;
    for (let next = session.written.get(`${id}@${latest}`); next !== undefined; next = session.written.get(`${id}@${latest}`)) latest = next;
    return latest;
  }

  function recordWrite(id: string, from: number, to: number) {
    if (to > from) session.written.set(`${id}@${from}`, to);
  }

  const opsOf = (id: string) => session.queue.getState().ops.filter((op) => op.entity === id);

  /** Lets go of what no change refers to, then takes in the newest saved copy. */
  function observe(id: string) {
    const { documents, ops } = session.queue.getState();
    const settled = Object.keys(documents).filter((entity) => !ops.some((op) => op.entity === entity));
    session.queue.dispatch(...settled.map((entity) => ({ entity, type: "forget" }) as const));
    for (const entity of settled) session.items.delete(entity);
    const saved = kind.saved(id);
    if (!saved) return;
    session.items.set(id, saved);
    session.queue.dispatch({ document: kind.document(saved, revisionOf(saved)), entity: id, type: "observed" });
  }

  /**
   * A draft that was opened before someone else's change must not go over it
   * unseen. Said once: who saves again then has decided.
   */
  function compare(seen: T, patch: Fields | null) {
    const saved = kind.saved(seen.id);
    if (!saved || seen.revision === undefined) return;
    if (kind.comparable?.(seen, saved) === false)
      throw new ChangeError(`This ${kind.name} changed elsewhere. Open it again to change it.`, "failed");
    const revision = revisionOf(saved);
    if (latestRevision(seen.id, seen.revision) >= revision || session.told.get(seen.id) === revision) return;
    if (patch) {
      const [before, now] = [kind.document(seen, 0).fields!, kind.document(saved, 0).fields!];
      if (Object.keys(patch).every((field) => JSON.stringify(before[field]) === JSON.stringify(now[field]))) return;
    }
    session.told.set(seen.id, revision);
    throw new ChangeError(patch
      ? "Also changed elsewhere. Save again to use yours."
      : "Changed elsewhere before it was deleted. Delete again to remove it anyway.", "failed");
  }

  /**
   * Shows the change now. Resolves with the saved item, rejects with the reason
   * when it is not saved. `keep` leaves a failed change in the list of unsaved
   * ones; without it the caller holds the draft and shows the reason.
   */
  async function edit(seen: T, patch: Fields, context: C, { keep = false } = {}): Promise<T> {
    if (isHeld(seen.id, patch)) {
      session.context = context;
      resume();
      return answerTo(seen, keep);
    }
    compare(seen, patch);
    session.context = context;
    observe(seen.id);
    if (session.queue.dispatch({ entity: seen.id, patch, type: "edit" }))
      throw new ChangeError(`This ${kind.name} is no longer available.`, "failed");
    resume();
    return answerTo(seen, keep);
  }

  /** Is this what the item will be, or already is? Then nothing more is sent. */
  function isHeld(id: string, patch: Fields) {
    const pending = opsOf(id).filter(isPending);
    if (pending.some((op) => !op.patch)) return false;
    const saved = kind.saved(id);
    const held = Object.assign({}, saved && kind.document(saved, 0).fields, ...pending.map((op) => op.patch)) as Fields;
    return Object.entries(patch).every(([field, value]) => JSON.stringify(held[field]) === JSON.stringify(value));
  }

  async function create(item: T, context: C): Promise<T> {
    session.context = context;
    const fields = kind.document(item, 0).fields!;
    // The same form saved again: its first request may be on its way, or done.
    if (kind.saved(item.id) || opsOf(item.id).some(isPending)) return edit(item, fields, context);
    for (const op of opsOf(item.id)) if (!isActive(op)) session.queue.dispatch({ id: op.id, type: "dismiss" });
    observe(item.id);
    session.items.set(item.id, item);
    if (session.queue.dispatch({ entity: item.id, fields, type: "create" }))
      throw new ChangeError(`This ${kind.name} is no longer available.`, "failed");
    resume();
    return answerTo(item, false);
  }

  /** Shows the deletion now. A failure is kept in the list of unsaved changes. */
  async function remove(seen: T, context: C) {
    compare(seen, null);
    session.context = context;
    observe(seen.id);
    if (session.queue.dispatch({ entity: seen.id, type: "remove" }))
      throw new ChangeError(`This ${kind.name} is no longer available.`, "failed");
    resume();
  }

  /** Nothing is sent until the server can be reached again. */
  function isWaiting(op: Op) {
    return op.state === "unanswered" || (op.state === "queued" && session.queue.getState().paused);
  }

  /** Runs `check` on every change of the queue until it is done. */
  function until(check: () => boolean) {
    let stop = () => {};
    // Not inside the dispatch that is telling about it.
    const run = () => { if (check()) stop(); };
    stop = store.subscribe(() => queueMicrotask(run));
    run();
  }

  function answerTo(item: T, keep: boolean): Promise<T> {
    const asked = session;
    const { id } = item;
    const mine = opsOf(id).findLast((op) => isActive(op) && op.patch);
    if (!mine) return Promise.resolve(kind.saved(id) ?? item);
    if (!keep) asked.editors.add(mine.id);
    return new Promise((resolve, reject) => {
      const finish = (error?: ChangeError) => {
        asked.editors.delete(mine.id);
        asked.notes.delete(mine.id);
        if (error) reject(error);
        else resolve(kind.saved(id) ?? item);
        return true;
      };
      until(() => {
        if (asked !== session) return finish(new ChangeError("The session ended before this change was saved.", "failed"));
        const op = opsOf(id).find((other) => other.id === mine.id);
        if (op && isWaiting(op))
          return finish(new ChangeError(`The server did not answer. This ${kind.name} is not saved yet; it is sent again when the server can be reached.`, "waiting", true));
        if (op && isPending(op)) return false;
        // An earlier change of the same fields that failed takes this one along.
        const failed = op ? (isActive(op) ? undefined : op) : opsOf(id).find((other) =>
          !isActive(other) && other.patch && Object.keys(mine.patch!).every((field) => field in other.patch!));
        const note = asked.notes.get(mine.id);
        if (!failed) return finish(note ? new ChangeError(note, "failed") : undefined);
        if (!keep && failed === op) {
          // The person reads it here, so the next save is their decision.
          if (failed.state === "conflict") asked.told.set(id, revisionOf(kind.saved(id) ?? item));
          asked.queue.dispatch({ id: failed.id, type: "dismiss" });
        }
        const again = failed.state === "conflict" && !keep ? " Save again to use yours." : "";
        return finish(new ChangeError(`${reasonOf(failed)}${again}`, "failed", keep));
      });
    });
  }

  /**
   * A write that waits for the server goes after the changes already on their
   * way. Resolves with the revision it has to name.
   */
  function settled(id: string, revision: number): Promise<number> {
    const asked = session;
    return new Promise((resolve, reject) => {
      until(() => {
        const pending = opsOf(id).filter(isPending);
        if (asked !== session) reject(new ChangeError("The session ended before this change was sent.", "failed"));
        else if (!pending.length) resolve(latestRevision(id, revision));
        else if (pending.some(isWaiting))
          reject(new ChangeError(`An earlier change to this ${kind.name} is still waiting for the server.`, "waiting"));
        else return false;
        return true;
      });
    });
  }

  async function send(asked: Session, request: Request): Promise<Answer> {
    if (!signedIn) return { type: "lost" };
    const during = signIns;
    const op = asked.queue.getState().ops.find(({ key }) => key === request.key)!;
    const context = asked.context!;
    const item = kind.saved(request.entity) ?? asked.items.get(request.entity)!;
    asked.items.set(item.id, item);
    const attempt = asked.attempts.get(op.key) ?? kind.attempt(item, op, { key: op.key, userId: account?.userId }, context);
    asked.attempts.set(op.key, attempt);
    try {
      const answer = await attempt.save();
      if (during !== signIns) return { type: "lost" };
      if (asked === session) recordWrite(request.entity, request.baseRev, answer.rev);
      return answer;
    } catch (error) {
      // The stores were emptied since. The same person asks again with the same key.
      if (during !== signIns) return { type: "lost" };
      const answer = await failure(asked, error, op, attempt);
      const duplicate = error instanceof EventMutationError && error.code === kind.duplicate;
      if (answer.type !== "refused" || !(op.attempts > 1 || duplicate)) return answer;
      return readAgain(item, request, answer, context);
    }
  }

  /**
   * An earlier attempt may have been saved although this one is refused: not
   * every server remembers what it saved under a key. The item itself tells.
   */
  async function readAgain(item: T, request: Request, refused: Answer, context: C): Promise<Answer> {
    let current: T | null | undefined;
    try {
      current = await kind.find(item, context);
    } catch {
      return { type: "lost" };
    }
    if (!current) return request.patch ? refused : { current: { fields: null, rev: request.baseRev }, type: "conflicted" };
    if (revisionOf(current) <= request.baseRev) return refused;
    return { current: kind.document(current, revisionOf(current)), type: "conflicted" };
  }

  async function failure(asked: Session, error: unknown, op: Op, attempt: Attempt): Promise<Answer> {
    // Nothing was decided about the change; the session is being read again.
    if (error instanceof EventMutationError && error.code === SESSION_USER_CHANGED_CODE) return { type: "lost" };
    const read = await attempt.read(error);
    if (read?.note) {
      if (asked.editors.has(op.id)) asked.notes.set(op.id, read.note);
      else kind.tell(read.note);
    }
    if (read) return read.answer;
    // Something new cannot be missing; what it was to be put into is.
    if (statusOf(error) === 404 && !op.creates) return { current: { fields: null, rev: op.baseRev }, type: "conflicted" };
    if (isUnanswered(error)) return { type: "lost" };
    return { reason: userFacingError(error, refusalOf(op)), type: "refused" };
  }

  function resume() {
    if (session.queue.getState().ops.some((op) => op.state === "unanswered")) session.queue.dispatch({ type: "resume" });
  }

  /** The saved items as the person should see them; the same list when nothing waits. */
  function apply(rows: T[]): T[] {
    const pending = session.queue.getState().ops.filter(isPending);
    if (!pending.length) return rows;
    const change = (row: T) => {
      let shown = row;
      for (const op of pending) {
        if (op.entity !== row.id) continue;
        if (!op.patch) return [];
        shown = kind.withFields(shown, op.patch);
      }
      return [shown];
    };
    const listed = new Set(rows.map((row) => row.id));
    const created = pending.flatMap((op) => op.creates && !listed.has(op.entity) ? [session.items.get(op.entity)!] : []);
    return [...rows, ...created].flatMap(change);
  }

  /** Every change that the server does not have, whatever became of it. */
  function unsaved(): Unsaved[] {
    const ops = session.queue.getState().ops.filter((op) => op.state !== "accepted");
    return ops.map((op) => {
      const item = kind.saved(op.entity) ?? session.items.get(op.entity)!;
      const patches = ops.filter((other) => other.entity === op.entity).map((other) => other.patch);
      return { asked: isPending(op) && op.attempts > 0, sendable: isPending(op), title: kind.withFields(item, Object.assign({}, ...patches)).title };
    });
  }

  /** Resolves when nothing is on its way any more: answered, or waiting again. */
  const sent = () => new Promise<void>((resolve) => {
    until(() => {
      const done = session.queue.getState().ops.filter(isPending).every(isWaiting);
      if (done) resolve();
      return done;
    });
  });

  /** Nothing of this is sent or shown any more. */
  function end() {
    const ended = session;
    session = open();
    ended.queue.stop();
    store.setState({ state: session.queue.getState() });
  }

  queues.add({ end, resume, sent, unsaved });
  return {
    apply, create, edit, latestRevision, recordWrite, remove, resume, settled, store,
    name: kind.name,
    dismiss: (op: Op) => session.queue.dispatch({ id: op.id, type: "dismiss" }),
    insist: (op: Op) => session.queue.dispatch({ id: op.id, type: "insist" }),
    retry: (op: Op) => session.queue.dispatch({ id: op.id, type: "retry" }),
    /** What the server did not take, except what an open editor shows itself. */
    failed: ({ ops }: State): Failed<T>[] => ops.flatMap((op) => {
      if (isActive(op) || session.editors.has(op.id)) return [];
      const item = kind.saved(op.entity) ?? session.items.get(op.entity);
      return item ? [{ item, op }] : [];
    }),
    /** How many wait for a server that does not answer. */
    waiting: ({ ops, paused }: State) => ops.filter((op) => isPending(op) && (paused || op.state === "unanswered" || op.attempts > QUIET_ATTEMPTS)).length,
  };
}

/** The server can be reached: sends what waited for it. */
export function resumeChanges() {
  for (const queue of queues) queue.resume();
}

/** What would be lost if the changes ended now. */
export function unsavedChanges() {
  const unsaved = [...queues].flatMap((queue) => queue.unsaved());
  return {
    /** How many of them the server may have already. */
    asked: unsaved.filter((change) => change.asked).length,
    count: unsaved.length,
    /** Whose they are, also when that person is not signed in any more. */
    email: account?.email,
    /** Some only wait to be sent; the others need a decision. */
    sendable: signedIn && unsaved.some((change) => change.sendable),
    /** None while nobody is signed in: somebody else may be looking. */
    titles: signedIn ? [...new Set(unsaved.map((change) => change.title))] : [],
  };
}

/** Sends what can be sent and waits for the answers. False when the sign-in ended meanwhile. */
export async function sendChanges(): Promise<boolean> {
  const during = signIns;
  resumeChanges();
  await Promise.all([...queues].map((queue) => queue.sent()));
  return during === signIns;
}

/** The changes end here and nothing more is sent. */
export function endChanges() {
  for (const queue of queues) queue.end();
}

/**
 * Who is signed in. Without anybody the changes are kept and nothing is sent.
 * The same account on the same server goes on with them; another one ends them.
 */
export function setChangeOwner(next: Account | null) {
  if (next && account && next.id !== account.id) endChanges();
  if (next) account = next;
  else signIns += 1;
  signedIn = next !== null;
}
