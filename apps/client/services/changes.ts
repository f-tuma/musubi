import { counted } from "@musubi/calendar/text";
import {
  contains, createQueue, isActive,
  type Answer, type Document, type Event as Change, type Fields, type Op, type Request, type State,
} from "@musubi/optimistic";
import { EventMutationError, SESSION_USER_CHANGED_CODE } from "@musubi/types";
import { uuidv7 } from "uuidv7";
import { createStore } from "zustand/vanilla";
import { isUnanswered, retryAtOf, statusOf, userFacingError } from "@/lib/network";
import {
  deleteOwner, discardFile, fileProblem, readServerTime, reopenFile, waitingOwners, writeServerTime,
  type FileProblem, type Waiting,
} from "./changesFile";
import { UnreadableChanges } from "./changesFormat";
import { storedChanges, type Account, type Asked, type Reminder } from "./storedChanges";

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
  /** Given the same for a key every time, so that a repeat is the same request. */
  attempt: (item: T, op: Op, sent: Sent, context: C) => Attempt;
  document: (item: T, rev: number) => Document;
  /** The code of a refusal that means "this key was used for something else". */
  duplicate: string;
  /** False when the seen copy may not be written back at all. */
  comparable?: (seen: T, saved: T) => boolean;
  /** Asks the server for the item again; nothing when it is not there. */
  find: (item: T, context: C) => Promise<T | null | undefined>;
  /**
   * For a server that forgets after a while which new items it has saved: says
   * why this one is not there. `now` is the server's time.
   */
  missing?: (item: T, context: C, now: Date) => Promise<string>;
  /** Also the word for it in messages. */
  name: "event" | "task";
  /** Reads an item back from the disk; throws when it is not one. */
  parse: (value: unknown) => T;
  /** The newest saved copy on this phone. */
  saved: (id: string) => T | undefined;
  /** For items that remind; the same rule may be set again. */
  setReminder?: (item: T, rule: Reminder) => Promise<void>;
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
  if (op.state === "gone") return op.reason ?? "No longer available.";
  if (op.state === "refused") return op.reason ?? refusalOf(op);
  return op.patch ? "Also changed elsewhere." : "Changed elsewhere before it was deleted.";
}

/** The first repeat is automatic and quick; after it the person is told. */
const QUIET_ATTEMPTS = 2;

/** Not known to be saved; the server may have named a time to come back. */
const lost = (error: unknown): Answer => ({ retryAt: retryAtOf(error), type: "lost" });

/** Each kind for itself, so that many changes do not go out in one burst after a start. */
const REQUESTS_AT_ONCE = 4;

/** `reminder`: chosen in the same form; set once the change is saved, however long that takes. */
type Options = Readonly<{ keep?: boolean; reminder?: Reminder }>;

const isPending = (op: Op) => isActive(op) && op.state !== "accepted";
const revisionOf = (item: Item) => item.revision ?? 0;

/** A server keeps what it saved under a key, and which events were deleted, for 30 days. */
const REMEMBERED_MS = 29 * 86_400_000;

/** A longer timer would run at once. One that runs early only sets the next. */
const LONGEST_TIMER_MS = 2 ** 31 - 1;

/** Why the stored changes are not in use. Nothing new is taken in until they are. */
export type Blocked = FileProblem | "unavailable";

const REMINDER_NOT_SET = "Event saved, but the reminder could not be scheduled.";
const NOT_IN_USE = "This phone cannot read its unsent changes, so nothing new was changed.";
const NOT_STORED = "This phone could not store the change, so it was not made. Free some space and try again.";

/** Whose the changes are. They outlive an expired session, but never go to somebody else. */
let account: Account | undefined;
/** Nothing is sent while nobody is signed in. */
let signedIn = false;
/** Counts the ends of sign-ins, where a start counts as one: an answer from before one is not taken in. */
let signIns = 0;

/** What lets waiting changes go on; the machine says what each of them means. */
type Sign = "confirmed" | "reconnected" | "resume" | "signal" | "wake";

/** `asked`: a request for it went out, so the server may have it. */
type Unsaved = Readonly<{ asked: boolean; sendable: boolean; title: string }>;

const queues = new Set<{
  blocked: () => Blocked | null;
  /** Deletes what is stored for this person. */
  discard: () => void;
  reconnected: () => void;
  reload: () => void;
  resume: () => boolean;
  sent: () => Promise<void>;
  unsaved: () => Unsaved[];
}>();

/**
 * The person's unconfirmed changes to one kind of item. Each is on the disk
 * before it is shown or sent, and until its answer is in the store. The stores
 * hold what the server sent; `apply` lays these changes over it.
 */
export function createChanges<T extends Item, C>(kind: Kind<T, C>) {
  type Session = {
    /** `op.key` -> what its first request was made from, as it is on the disk. */
    asked: Map<string, Asked<T>>;
    blocked: Blocked | null;
    context: C | undefined;
    discard: () => void;
    /** Failures that an open editor shows itself. */
    editors: Set<string>;
    /** Read from the disk, and the server was not read since: nothing is sent. */
    held: boolean;
    /** The whole item behind each document; the machine holds only its fields. */
    items: Map<string, T>;
    /** `op.id` -> what its editor has to say although the change is saved. */
    notes: Map<string, string>;
    queue: ReturnType<typeof createQueue>;
    /** Item -> the reminder that is set once a change of it is saved. */
    reminders: Map<string, Reminder>;
    /** Throws when the disk does not take it. */
    save: (next: State) => void;
    /** What happened while the changes were held; it counts as soon as they go on. */
    sign: "reconnected" | "resume" | undefined;
    /** `id` -> the foreign revision the person was told about. */
    told: Map<string, number>;
    /** `id@revision` -> the revision an own write made of it. */
    written: Map<string, number>;
  };

  let session = open();
  /** The value of `signIns` in which the changes were last sent. */
  let sentIn = 1;
  const shown = () => ({ blocked: session.blocked, state: session.queue.getState() });
  const store = createStore<{ blocked: Blocked | null; state: State }>(shown);

  function load() {
    if (!account) return { blocked: null };
    const disk = storedChanges(account, kind.name, kind.parse);
    try {
      const problem = fileProblem();
      return problem ? { blocked: problem.problem, disk } : { blocked: null, disk, stored: disk.load() };
    } catch (error) {
      console.error(error);
      return { blocked: error instanceof UnreadableChanges ? "unreadable" as const : "unavailable" as const, disk };
    }
  }

  function open(): Session {
    const { blocked, disk, stored } = load();
    const queue = createQueue({
      atOnce: REQUESTS_AT_ONCE,
      // Stops while an Android phone sleeps. A clock set back in the same pause as a sleep can then
      // start that pause again, but never makes it longer.
      elapsed: () => performance.now(),
      initial: stored?.state,
      key: uuidv7,
      now: () => Date.now(),
      random: Math.random,
      report: (error) => console.error(error),
      save: (next) => opened.save(next),
      send: (request) => send(opened, request),
      wake(at, run) {
        const timer = setTimeout(run, Math.min(Math.max(0, at - Date.now()), LONGEST_TIMER_MS));
        return () => clearTimeout(timer);
      },
    });
    const opened: Session = {
      save(next) {
        if (!disk || blocked) throw new Error("There is nowhere to store changes.");
        opened.asked = disk.save(next, (id) => itemOf(opened, id), opened.reminders, opened.asked);
      },
      asked: stored?.asked ?? new Map(), blocked, context: undefined, discard: () => disk?.remove(),
      editors: new Set(), held: Boolean(stored), items: stored?.items ?? new Map(), notes: new Map(), queue,
      reminders: stored?.reminders ?? new Map(), sign: undefined, told: new Map(), written: new Map(),
    };
    queue.subscribe(() => {
      // A reminder goes with the last change of its item.
      for (const id of opened.reminders.keys())
        if (!queue.getState().ops.some((op) => op.entity === id)) opened.reminders.delete(id);
      if (opened !== session) return;
      store.setState(shown());
    });
    return opened;
  }

  const itemOf = (from: Session, id: string) => kind.saved(id) ?? from.items.get(id)!;

  /** What a person does. Throws when the disk does not take it; then nothing has changed. */
  const decide = (...events: readonly Change[]) => taken(() => session.queue.dispatch(...events));

  function taken<R>(write: () => R): R {
    if (session.blocked || !account) throw new ChangeError(NOT_IN_USE, "failed");
    try {
      return write();
    } catch (error) {
      console.error("A change could not be stored:", error);
      throw new ChangeError(NOT_STORED, "failed");
    }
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

  /** Runs `decision` with the reminder that was chosen with it: the disk takes both or neither. */
  function withReminder(id: string, reminder: Reminder | undefined, decision: () => string | null): string | null {
    const { reminders } = session;
    if (reminder === undefined) return decision();
    const before = reminders.get(id);
    const undo = () => { if (before === undefined) reminders.delete(id); else reminders.set(id, before); };
    reminders.set(id, reminder);
    try {
      const rejected = decision();
      if (rejected) undo();
      return rejected;
    } catch (error) {
      undo();
      throw error;
    }
  }

  const opsOf = (id: string) => session.queue.getState().ops.filter((op) => op.entity === id);

  /** Lets go of what no change refers to, then takes in the newest saved copy. */
  function observe(id: string) {
    const { documents, ops } = session.queue.getState();
    const settled = Object.keys(documents).filter((entity) => !ops.some((op) => op.entity === entity));
    decide(...settled.map((entity) => ({ entity, type: "forget" }) as const));
    for (const entity of settled) session.items.delete(entity);
    const saved = kind.saved(id);
    if (!saved) return;
    session.items.set(id, saved);
    decide({ document: kind.document(saved, revisionOf(saved)), entity: id, type: "observed" });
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
   * Shows the change now. Resolves with the item when it is saved, or when it
   * waits on this phone for the server (`isWaitingFor`), and rejects with the
   * reason when it is neither. With `keep` a failed change stays in the list of
   * unsaved ones, and one that waits rejects; without it the caller holds the
   * draft and shows the reason.
   */
  async function edit(seen: T, patch: Fields, context: C, { keep = false, reminder }: Options = {}): Promise<T> {
    if (isHeld(seen.id, patch)) {
      session.context = context;
      if (opsOf(seen.id).some(isPending)) withReminder(seen.id, reminder, () => {
        taken(() => session.save(session.queue.getState()));
        return null;
      });
      else await setReminder(seen, reminder);
      return answerTo(seen, keep);
    }
    compare(seen, patch);
    session.context = context;
    observe(seen.id);
    if (withReminder(seen.id, reminder, () => decide({ entity: seen.id, patch, type: "edit" })))
      throw new ChangeError(`This ${kind.name} is no longer available.`, "failed");
    if (!opsOf(seen.id).some(isPending)) await setReminder(seen, reminder);
    return answerTo(seen, keep);
  }

  /** For a reminder that no change takes along. The item is saved, whatever becomes of it. */
  async function setReminder({ id }: T, rule: Reminder | undefined) {
    const item = kind.saved(id);
    if (rule === undefined || !item) return;
    try {
      await kind.setReminder!(item, rule);
    } catch (error) {
      console.warn("A reminder could not be set:", error);
      kind.tell(REMINDER_NOT_SET);
    }
  }

  /** Is this what the item will be, or already is? Then nothing more is sent. */
  function isHeld(id: string, patch: Fields) {
    const pending = opsOf(id).filter(isPending);
    if (pending.some((op) => !op.patch)) return false;
    const saved = kind.saved(id);
    const held = Object.assign({}, saved && kind.document(saved, 0).fields, ...pending.map((op) => op.patch)) as Fields;
    return Object.entries(patch).every(([field, value]) => JSON.stringify(held[field]) === JSON.stringify(value));
  }

  async function create(item: T, context: C, options: Options = {}): Promise<T> {
    session.context = context;
    const fields = kind.document(item, 0).fields!;
    // The same form saved again: its first request may be on its way, or done.
    if (kind.saved(item.id) || opsOf(item.id).some(isPending)) return edit(item, fields, context, options);
    for (const op of opsOf(item.id)) if (!isActive(op)) decide({ id: op.id, type: "dismiss" });
    observe(item.id);
    session.items.set(item.id, item);
    if (withReminder(item.id, options.reminder, () => decide({ entity: item.id, fields, type: "create" })))
      throw new ChangeError(`This ${kind.name} is no longer available.`, "failed");
    return answerTo(item, false);
  }

  /** Shows the deletion now. A failure is kept in the list of unsaved changes. */
  async function remove(seen: T, context: C) {
    compare(seen, null);
    session.context = context;
    observe(seen.id);
    if (decide({ entity: seen.id, type: "remove" }))
      throw new ChangeError(`This ${kind.name} is no longer available.`, "failed");
  }

  /** Not sent until the server can be reached again; the changes of one item go one after the other. */
  function isWaiting(op: Op, { ops, paused } = session.queue.getState()) {
    if (op.state !== "queued") return op.state === "unanswered";
    // Behind the others, none of which gets an answer.
    const full = ops.filter((other) => other.state === "sending").length >= REQUESTS_AT_ONCE;
    return paused || ops.some((other) => other.state === "unanswered" && (full || other.entity === op.entity));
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
        else resolve(apply([kind.saved(id) ?? item])[0] ?? item);
        return true;
      };
      until(() => {
        if (asked !== session) return finish(new ChangeError("The session ended before this change was saved.", "failed"));
        const op = opsOf(id).find((other) => other.id === mine.id);
        if (op && isWaiting(op)) {
          const message = `This ${kind.name} is stored on this phone and is sent when the server can be reached.`;
          if (keep) return finish(new ChangeError(message, "waiting", true));
          // An open form has done its part: the change outlives it, and the app.
          kind.tell(message);
          return finish();
        }
        if (op && isPending(op)) return false;
        // An earlier change of the same fields that failed takes this one along.
        const failed = op ? (isActive(op) ? undefined : op) : opsOf(id).find((other) =>
          !isActive(other) && other.patch && Object.keys(mine.patch!).every((field) => field in other.patch!));
        const note = asked.notes.get(mine.id);
        if (!failed) return finish(note ? new ChangeError(note, "failed") : undefined);
        if (!keep && failed === op) {
          // The person reads it here, so the next save is their decision.
          if (failed.state === "conflict") asked.told.set(id, revisionOf(kind.saved(id) ?? item));
          // One that the disk does not let go of stays in the list as well.
          try { decide({ id: failed.id, type: "dismiss" }); } catch (error) { console.error(error); }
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
        else if (pending.some((op) => isWaiting(op)))
          reject(new ChangeError(`An earlier change to this ${kind.name} is still waiting for the server.`, "waiting"));
        else return false;
        return true;
      });
    });
  }

  async function send(asked: Session, request: Request): Promise<Answer> {
    const { context } = asked;
    if (!signedIn || asked.held || !context) return { type: "lost" };
    const during = signIns;
    const op = asked.queue.getState().ops.find(({ key }) => key === request.key)!;
    const answer = await ask(asked, op, request, context);
    const isSaved = answer.type === "accepted"
      || (answer.type === "conflicted" && (op.creates ? answer.current.fields !== null : contains(answer.current, op.patch)));
    if (during !== signIns || !isSaved || !op.patch) return answer;
    // Somebody deleted it since.
    if (answer.type === "accepted" && !kind.saved(op.entity)) return answer;
    return await remind(asked, op) ?? answer;
  }

  /**
   * Sets the reminder that was chosen with a change which the server has now.
   * The change stays on the disk until then: without an answer both are asked
   * for again, and the change is known by its key.
   */
  async function remind(asked: Session, { entity }: Op): Promise<Answer | undefined> {
    const { reminders } = asked;
    // Another one may be chosen while this one is on its way.
    for (let rule = reminders.get(entity); rule !== undefined; rule = reminders.get(entity)) {
      try {
        await kind.setReminder!(itemOf(asked, entity), rule);
      } catch (error) {
        if (isUnanswered(error)) return lost(error);
        console.warn("The server did not take a reminder:", error);
        kind.tell(REMINDER_NOT_SET);
      }
      if (reminders.get(entity) === rule) reminders.delete(entity);
    }
  }

  async function ask(asked: Session, op: Op, request: Request, context: C): Promise<Answer> {
    const during = signIns;
    const { at, item } = asked.asked.get(op.key)!;
    if (kind.missing && op.creates && op.attempts > 1) {
      const now = serverTime();
      if (!at || !now || now.getTime() - Date.parse(at) > REMEMBERED_MS) return lookUp(item, context);
    }
    const attempt = kind.attempt(item, op, { key: op.key, userId: account?.userId }, context);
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

  /** The server may have saved this new item so long ago that it would make it again. */
  async function lookUp(item: T, context: C): Promise<Answer> {
    try {
      const current = await kind.find(item, context);
      if (current) return { current: kind.document(current, revisionOf(current)), type: "conflicted" };
      return { current: { fields: null, rev: 0 }, reason: await kind.missing!(item, context, serverTime() ?? new Date()), type: "conflicted" };
    } catch (error) {
      return lost(error);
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
    } catch (error) {
      return lost(error);
    }
    if (!current) return request.patch ? refused : { current: { fields: null, rev: request.baseRev }, type: "conflicted" };
    if (revisionOf(current) <= request.baseRev) return refused;
    return { current: kind.document(current, revisionOf(current)), type: "conflicted" };
  }

  async function failure(asked: Session, error: unknown, op: Op, attempt: Attempt): Promise<Answer> {
    // Nothing was decided about the change; the session is being read again.
    if (error instanceof EventMutationError && error.code === SESSION_USER_CHANGED_CODE) return lost(error);
    const read = await attempt.read(error);
    if (read?.note) {
      if (asked.editors.has(op.id)) asked.notes.set(op.id, read.note);
      else kind.tell(read.note);
    }
    if (read) return read.answer;
    // Something new cannot be missing; what it was to be put into is.
    if (statusOf(error) === 404 && !op.creates) return { current: { fields: null, rev: op.baseRev }, type: "conflicted" };
    if (isUnanswered(error)) return lost(error);
    return { reason: userFacingError(error, refusalOf(op)), type: "refused" };
  }

  /** What kept the stored changes out of use may have passed. */
  function recover() {
    if (!session.blocked) return;
    reopenFile();
    reload();
  }

  /** The person asked: sends everything now. False when the disk does not let the changes go on. */
  function resume() {
    recover();
    // Read from the disk, they go as asked once the server was read.
    if (session.held) session.sign = "resume";
    return go("resume");
  }

  /** The network was really lost and is back. */
  function reconnected() {
    if (session.held) session.sign ??= "reconnected";
    if (signedIn) go("reconnected");
  }

  function go(...types: readonly Sign[]) {
    if (session.blocked) return false;
    const { ops, paused } = session.queue.getState();
    // What is on its way may have lost its answer with the network.
    const anew = types.some((type) => type === "confirmed" || type === "reconnected");
    if (session.held || !ops.some((op) => op.state === "unanswered" || (paused && isPending(op)) || (anew && op.state === "sending"))) return true;
    try {
      decide(...types.map((type) => ({ type })));
      return true;
    } catch {
      return false;
    }
  }

  /**
   * The server was read: the store holds what it has now, and its time is known.
   * What waited goes when it has rested long enough, which a restart does not
   * shorten; a sign-in, or what happened while it was held, does.
   */
  function ready(context: C) {
    if (!signedIn) return;
    recover();
    session.context = context;
    const { held, sign } = session;
    const signs: Sign[] = [held ? "wake" : "signal"];
    if (signIns > sentIn) signs.push("confirmed");
    if (sign) signs.push(sign);
    Object.assign(session, { held: false, sign: undefined });
    if (go(...signs)) sentIn = signIns;
    else Object.assign(session, { held, sign });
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
      const item = itemOf(session, op.entity);
      const patches = ops.filter((other) => other.entity === op.entity).map((other) => other.patch);
      return { asked: isPending(op) && op.attempts > 0, sendable: isPending(op), title: kind.withFields(item, Object.assign({}, ...patches)).title };
    });
  }

  /** Resolves when nothing is on its way any more: answered, or waiting again. */
  const sent = () => new Promise<void>((resolve) => {
    until(() => {
      const done = session.queue.getState().ops.filter(isPending).every((op) => isWaiting(op));
      if (done) resolve();
      return done;
    });
  });

  /** Goes on with what is on the disk for the person who is signed in now. */
  function reload() {
    const ended = session;
    session = open();
    ended.queue.stop();
    store.setState(shown());
  }

  queues.add({ blocked: () => session.blocked, discard: () => session.discard(), reconnected, reload, resume, sent, unsaved });
  return {
    apply, create, edit, latestRevision, ready, recordWrite, remove, resume, setReminder, settled, store,
    name: kind.name,
    dismiss: (op: Op) => decide({ id: op.id, type: "dismiss" }),
    insist: (op: Op) => decide({ id: op.id, type: "insist" }),
    retry: (op: Op) => decide({ id: op.id, type: "retry" }),
    /** What the server did not take, except what an open editor shows itself. */
    failed: ({ ops }: State): Failed<T>[] => ops.flatMap((op) => {
      if (isActive(op) || session.editors.has(op.id)) return [];
      const item = kind.saved(op.entity) ?? session.items.get(op.entity);
      return item ? [{ item, op }] : [];
    }),
    /** The reminder that is set once the changes of this item are saved. */
    reminderOf: (id: string) => session.reminders.get(id),
    isWaitingFor: (id: string) => opsOf(id).filter(isPending).some((op) => isWaiting(op)),
    /** Each change that waits for a server that does not answer, by its item. */
    waiting: (state: State) => state.ops.flatMap((op) =>
      isPending(op) && (state.paused || isWaiting(op, state) || op.attempts > QUIET_ATTEMPTS) ? [op.entity] : []),
  };
}

/** "Try now": sends what waits. False when this phone does not let it go on. */
export function resumeChanges() {
  return [...queues].map((queue) => queue.resume()).every(Boolean);
}

/** The network was really lost and is back: sends what waits after a short rest. */
export function reconnectChanges() {
  for (const queue of queues) queue.reconnected();
}

/** Closer than this, two times of the server are the same: the disk is not written at every refresh. */
const SAME_TIME_MS = 3_600_000;

/** The newest time that a server named, also when the disk did not take it. */
let newestTime: Readonly<{ at: Date; owner: string }> | undefined;

function serverTime() {
  if (newestTime && newestTime.owner === account?.id) return newestTime.at;
  const at = account && readServerTime(account.id);
  return at ? new Date(at) : null;
}

/** The age of a change is counted between times that the server named; the clock of the phone can be changed. */
export function noteServerTime(value: Date | string) {
  const at = new Date(value);
  if (!account || Number.isNaN(at.getTime())) return;
  // A change is stored with the time that the disk knows, and that may only be
  // too early: it then looks older than it is, and is looked up before it is made again.
  newestTime = { at, owner: account.id };
  try {
    const known = readServerTime(account.id);
    if (!known || Math.abs(at.getTime() - Date.parse(known)) > SAME_TIME_MS) writeServerTime(account.id, at.toISOString());
  } catch (error) {
    console.warn("The time of the server could not be stored:", error);
  }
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

const reload = () => { for (const queue of queues) queue.reload(); };

/**
 * The changes of this person end here and nothing more is sent. Throws, with
 * all of them kept, when the disk does not let go of them. What could not be
 * read stays: nobody was asked about it.
 */
export function endChanges() {
  if ([...queues].some((queue) => queue.blocked())) {
    for (const queue of queues) if (!queue.blocked()) queue.discard();
  } else if (account) deleteOwner(account.id);
  reload();
}

/** Whose changes wait on this phone, also when nobody is signed in. */
export function keptChanges(): Waiting[] {
  try {
    return waitingOwners().filter(({ count }) => count > 0);
  } catch (error) {
    console.warn("The unsent changes could not be counted:", error);
    return [];
  }
}

/** For somebody who does not come back. */
export function discardKept(owner: string) {
  if (owner === account?.id) endChanges();
  else deleteOwner(owner);
}

/** What the person has to know before the stored changes that are not in use are thrown away. */
export function blockedChanges() {
  const problem = fileProblem();
  return { count: problem?.count ?? null, emails: problem?.emails ?? [] };
}

/** Throws away the stored changes that are not in use, and only those. */
export function discardBlocked() {
  if (fileProblem()) discardFile();
  else for (const queue of queues) if (queue.blocked() === "unreadable") queue.discard();
  for (const queue of queues) if (queue.blocked()) queue.reload();
}

/**
 * Who is signed in. Without anybody nothing is sent. The same account on the
 * same server goes on with its changes; those of another one stay on the disk,
 * unseen and unsent, until that person is back.
 */
export function setChangeOwner(next: Account | null) {
  const other = next !== null && next.id !== account?.id;
  if (!next || other) signIns += 1;
  if (next) account = next;
  signedIn = next !== null;
  if (other) reload();
}

/**
 * Nothing more is sent while the person signs out, and no answer is taken in.
 * What this returns lets the changes go on when the sign-in did not end.
 */
export function holdChanges(): () => void {
  const held = account;
  if (!held || !signedIn) return () => {};
  setChangeOwner(null);
  const during = signIns;
  return () => { if (during === signIns) setChangeOwner(held); };
}
