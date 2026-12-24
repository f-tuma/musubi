import { RECONNECT_INTERVAL_MS, reconnectDelay, retryDelay } from "./retry";

/**
 * What the person sees = the newest server document + their unconfirmed
 * changes, in order. Only server answers write documents; a change is never
 * undone, it only leaves the list. Delivery to a calendar provider starts
 * after a change has left, and is told by the server's own document.
 *
 * A field is the smallest thing that can conflict. Values that only make sense
 * together (a start and an end) belong in one field.
 */
export type Fields = Readonly<Record<string, unknown>>;

/** A server document at a revision. `fields: null` means that it was deleted, or
 * at revision 0 that it was never there. */
export type Document = Readonly<{ fields: Fields | null; rev: number }>;

export type OpState =
  /** Waiting to be sent. Its content may change only before the first attempt. */
  | "queued"
  /** One request is out. */
  | "sending"
  /** The request may have been saved, or not. The same key asks again. */
  | "unanswered"
  /** Saved as `acceptedRev`, which no document shows yet. */
  | "accepted"
  /** Someone else changed the same fields. The person chooses. */
  | "conflict"
  /** The entity no longer exists, so there is nothing to change. */
  | "gone"
  /** The server said no. Kept as a draft with its reason. */
  | "refused";

export type Op = Readonly<{
  acceptedRev: number | null;
  /**
   * Sent together with this change but not in the document, so nobody else can
   * be in its way. Only the caller knows what it is; `undefined` means nothing.
   */
  along?: unknown;
  attempts: number;
  baseRev: number;
  /** The entity does not exist before this change; `patch` is all of it. */
  creates: boolean;
  entity: string;
  /** Lost answers in a row that the pause between tries grows with. */
  failures: number;
  /** Stable name for the UI. `key` changes when the change is rebased. */
  id: string;
  /** Idempotency key. One key is only ever sent with one body. */
  key: string;
  /** The program version that formed the values, which says how they are to be read. */
  madeBy: string;
  /** An unanswered change is not sent before this time unless the person asks. */
  notBefore: number;
  /** The new values, none when only `along` is new, or `null` to delete the entity. */
  patch: Fields | null;
  reason: string | null;
  rebases: number;
  /** Edits that never were saved and that this delete took off the list. */
  replaced: readonly Op[];
  /** When `notBefore` and `retryAt` were set. A clock that shows less was set back. */
  restsFrom: number;
  /** The time the server named to come back; only the person may ask before it. */
  retryAt: number;
  /** The server gave a sign of life before `notBefore`: send it then. */
  signalled: boolean;
  since: number;
  state: OpState;
  /** What the person saw in the fields they changed (all, for a delete). */
  was: Fields;
}>;

export type State = Readonly<{
  /** Newest known document of every entity that was ever changed here. */
  documents: Readonly<Record<string, Document>>;
  ops: readonly Op[];
  /** The server asked for a pause; nothing is sent until `resume`. */
  paused: boolean;
  /** When a network that came back last started the pauses anew. */
  reconnectedAt: number | null;
}>;

export type Event =
  /** `entity` is a new ID, which the server keeps. */
  | Readonly<{ along?: unknown; entity: string; fields: Fields; type: "create" }>
  | Readonly<{ along?: unknown; entity: string; patch: Fields; type: "edit" }>
  | Readonly<{ entity: string; type: "remove" }>
  | Readonly<{ document: Document; entity: string; type: "observed" }>
  | Readonly<{ key: string; rev: number; type: "accepted" }>
  /** `reason` is kept when there is nothing left to change. */
  | Readonly<{ current: Document; key: string; reason?: string; type: "conflicted" }>
  | Readonly<{ key: string; reason: string; type: "refused" }>
  /**
   * No answer. `retryAt` is set when the server named a time to come back,
   * which holds every change. `waitsUntil` holds only this one: a calendar
   * account behind the server is busy until then.
   */
  | Readonly<{ key: string; retryAt?: number; type: "lost"; waitsUntil?: number }>
  /** The person asked: send now, whatever time the server named, and start the pauses anew. */
  | Readonly<{ type: "resume" }>
  /** The session was confirmed: start the pauses anew, but keep to the time the server named. */
  | Readonly<{ type: "confirmed" }>
  /** The network was really lost and is back: the same after a short rest. */
  | Readonly<{ type: "reconnected" }>
  /** The app or the server came back: send what has rested long enough. */
  | Readonly<{ type: "signal" }>
  /** The clock was set back by so many ms: what waits for a time still waits as long as before. */
  | Readonly<{ by: number; type: "clock-set-back" }>
  /** The time of a `wake` effect has come. */
  | Readonly<{ type: "wake" }>
  /** "Use mine". */
  | Readonly<{ id: string; type: "insist" }>
  /** "Try again": a refused change is made once more, as a new one. */
  | Readonly<{ id: string; type: "retry" }>
  /** "Keep theirs", or the draft was dropped. */
  | Readonly<{ id: string; type: "dismiss" }>
  /** No list the person can see is older than this document any more. */
  | Readonly<{ entity: string; type: "forget" }>;

export type Request = Pick<Op, "baseRev" | "entity" | "key" | "patch">;

export type Effect =
  | Readonly<{ request: Request; type: "send" }>
  | Readonly<{ at: number; type: "wake" }>;

export type Ports = Readonly<{
  /** The most requests that may be out together; without it there is no limit. */
  atOnce?: number;
  key: () => string;
  /** The version of this program. Changes of two versions never become one. */
  madeBy: string;
  now: () => number;
  random: () => number;
}>;

/** `rejected` names why an event does not apply; the state is then unchanged. */
export type Step = Readonly<{ effects: readonly Effect[]; rejected: string | null; state: State }>;

export const emptyState: State = { documents: {}, ops: [], paused: false, reconnectedAt: null };

const MAX_REBASES = 3;
/** One repeat covers a dropped connection; more must wait for `resume`. */
const ATTEMPTS_BEFORE_WAITING = 2;

/** The states in which each event about one change applies. */
const APPLIES = {
  accepted: ["sending"],
  conflicted: ["sending"],
  dismiss: ["conflict", "gone", "refused"],
  insist: ["conflict"],
  lost: ["sending"],
  refused: ["sending"],
  retry: ["refused"],
} as const satisfies Partial<Record<Event["type"], readonly OpState[]>>;

/** Is this change part of what the person sees? */
export function isActive(op: Op) {
  return op.state === "queued" || op.state === "sending" || op.state === "unanswered" || op.state === "accepted";
}

/** Changes that would be lost if the app closed now. */
export function unsaved(state: State) {
  return state.ops.filter(op => isActive(op) && op.state !== "accepted");
}

/**
 * The document the person should see. A caller that reads documents elsewhere
 * passes what it holds: a newer document and the change it already contains
 * trade places in this one call, and an older one never replaces a newer one.
 */
export function view(state: State, entity: string, held?: Document): Document | undefined {
  const known = state.documents[entity];
  const base = held && (!known || replaces(held, known)) ? held : known;
  if (!base) return undefined;
  let fields = base.fields;
  for (const op of state.ops) {
    if (op.entity !== entity || !isActive(op) || !(fields || op.creates)) continue;
    if (op.acceptedRev !== null && op.acceptedRev <= base.rev) continue;
    fields = op.patch && { ...fields, ...op.patch };
  }
  return { fields, rev: base.rev };
}

/**
 * Who learns of a deletion without its revision names the last one they knew,
 * so a live copy of that same revision is the older of the two.
 */
function replaces(next: Document, known: Document) {
  return next.rev > known.rev || (next.rev === known.rev && (!next.fields || known.fields !== null));
}

export function reduce(state: State, event: Event, ports: Ports): Step {
  // The event that tells the step moves the times itself; they move once.
  const next = apply(event.type === "clock-set-back" ? state : onClock(state, ports), event, ports);
  if (typeof next === "string") return { effects: [], rejected: next, state };
  const effects: Effect[] = [];
  if (event.type === "lost" && event.retryAt !== undefined) effects.push({ at: event.retryAt, type: "wake" });
  if (event.type !== "lost" || event.waitsUntil !== undefined) {
    const times = next.paused ? [] : next.ops.filter(op => op.state === "unanswered" && op.signalled).map(op => op.notBefore);
    if (times.length) effects.push({ at: Math.min(...times), type: "wake" });
  }
  return { effects, rejected: null, state: send(settle(next), effects, ports.atOnce) };
}

/**
 * A clock that shows less than when a pause was set hides how much of it is
 * over, also after a restart. It then counts from now: a change never waits
 * longer than the pause is.
 */
function onClock(state: State, ports: Ports): State {
  if (!state.ops.length) return state;
  const now = ports.now();
  if (!state.ops.some(op => op.restsFrom > now)) return state;
  return { ...state, ops: state.ops.map(op => op.restsFrom > now ? earlier(op, op.restsFrom - now) : op) };
}

/** A time that was never set is 0 and stays so. */
function earlier(op: Op, by: number): Op {
  const less = (at: number) => Math.max(0, at - by);
  return { ...op, notBefore: less(op.notBefore), restsFrom: less(op.restsFrom), retryAt: less(op.retryAt) };
}

function apply(state: State, event: Event, ports: Ports): State | string {
  switch (event.type) {
    case "create":
      return create(state, event.entity, event.fields, event.along, ports);
    case "edit":
      return edit(state, event.entity, event.patch, event.along, ports);
    case "remove":
      return remove(state, event.entity, ports);
    case "observed":
      return observe(state, event.entity, event.document);
    case "forget": {
      if (state.ops.some(op => op.entity === event.entity)) return "forget: it has a change";
      const { [event.entity]: _, ...documents } = state.documents;
      return { ...state, documents };
    }
    case "resume":
      return {
        ...state,
        ops: state.ops.map(op => op.state === "unanswered" ? { ...op, failures: 0, state: "queued" } : op),
        paused: false,
      };
    case "confirmed":
      return state.paused ? state : { ...state, ops: anew(state.ops, ports.now(), 0) };
    case "reconnected":
      return reconnected(state, ports);
    case "clock-set-back":
      return {
        ...state,
        ops: state.ops.map(op => ({ ...earlier(op, event.by), since: Math.max(0, op.since - event.by) })),
        reconnectedAt: state.reconnectedAt === null ? null : state.reconnectedAt - event.by,
      };
    case "signal":
      return state.paused ? state : { ...state, ops: signalled(state.ops, true, ports.now()) };
    case "wake":
      // The end of a pause that the server asked for is a sign for every change.
      return { ...state, ops: signalled(state.ops, state.paused, ports.now()), paused: false };
  }
  const op = state.ops.find(item => "key" in event ? item.key === event.key : item.id === event.id);
  if (!op) return `${event.type}: unknown change`;
  if (!(APPLIES[event.type] as readonly OpState[]).includes(op.state)) return `${event.type}: change is ${op.state}`;
  switch (event.type) {
    case "accepted":
      return put({ ...state, ops: rested(state.ops, ports.now()) }, { ...op, acceptedRev: event.rev, state: "accepted" });
    case "refused":
      return fail(state, op, "refused", event.reason);
    case "conflicted":
      return rebase(observe(state, op.entity, event.current), op, ports, event.reason ?? null);
    case "lost":
      return lose(state, op, event, ports);
    case "dismiss":
      return drop(state, op);
    case "retry": {
      const rest = drop(state, op);
      if (view(state, op.entity)?.fields) return again(rest, op, ports);
      if (op.creates) return { ...state, ops: [...rest.ops, renewed(op, ports)] };
      return op.patch ? fail(state, op, "gone", null) : rest;
    }
    case "insist": {
      if (!view(state, op.entity)?.fields) return "insist: the entity is deleted";
      if (!op.patch) return again(drop(state, op), op, ports);
      const mine = { ...renewed(op, ports), rebases: 0, was: pick(saved(state, op.entity).fields!, op.patch) };
      // It is sent after everything already on its way, so it goes last.
      return { ...state, ops: [...drop(state, op).ops, mine] };
    }
  }
}

function lose(state: State, op: Op, { retryAt, waitsUntil }: Readonly<{ retryAt?: number; waitsUntil?: number }>, ports: Ports): State {
  const repeatsAtOnce = op.attempts < ATTEMPTS_BEFORE_WAITING;
  if (repeatsAtOnce && retryAt === undefined && waitsUntil === undefined) return put(state, { ...op, state: "queued" });
  const failures = repeatsAtOnce ? op.failures : op.failures + 1;
  const now = ports.now();
  const earliest = repeatsAtOnce ? 0 : now + Math.ceil(retryDelay(failures, ports.random()));
  const named = retryAt ?? waitsUntil ?? op.retryAt;
  // A change that waits alone goes out when its wait is over, without another sign.
  const next = put(state, { ...op, failures, notBefore: Math.max(earliest, named), restsFrom: now, retryAt: named, signalled: retryAt === undefined && waitsUntil !== undefined, state: "unanswered" });
  return retryAt === undefined ? next : { ...next, paused: true };
}

/** Send the changes that have rested; remember the sign for those that have not. */
function signalled(ops: readonly Op[], all: boolean, now: number): readonly Op[] {
  return ops.map(op => {
    if (op.state !== "unanswered" || !(all || op.signalled)) return op;
    return op.notBefore <= now ? { ...op, state: "queued" } : { ...op, signalled: true };
  });
}

/** The server saves again, so no change has to rest longer than the server asked. */
function rested(ops: readonly Op[], now: number) {
  return signalled(ops.map(op => op.state === "unanswered" ? { ...op, failures: 0, notBefore: op.retryAt } : op), false, now);
}

/** Start the pauses anew and send after `delay`, but not before the time the server named. */
function anew(ops: readonly Op[], now: number, delay: number) {
  const reset = ops.map(op => {
    if (op.state === "unanswered") return { ...op, failures: 0, notBefore: Math.max(now + delay, op.retryAt), restsFrom: now };
    // It left before the network was lost, so its answer may be lost as well.
    return op.state === "sending" ? { ...op, failures: 0 } : op;
  });
  return signalled(reset, true, now);
}

function reconnected(state: State, ports: Ports): State {
  if (state.paused) return state;
  const now = ports.now();
  const again = state.reconnectedAt === null || now - state.reconnectedAt >= RECONNECT_INTERVAL_MS;
  if (!again) return { ...state, ops: signalled(state.ops, true, now) };
  if (!state.ops.some(op => op.state === "unanswered" || op.state === "sending")) return state;
  return { ...state, ops: anew(state.ops, now, Math.ceil(reconnectDelay(ports.random()))), reconnectedAt: now };
}

/** Values stay those of the version that formed them; a deletion has none. */
function again(state: State, { along, entity, madeBy, patch }: Op, ports: Ports) {
  return patch ? edit(state, entity, patch, along, { ...ports, madeBy }) : remove(state, entity, ports);
}

function create(state: State, entity: string, fields: Fields, along: unknown, ports: Ports): State | string {
  if (state.documents[entity]) return "create: it exists already";
  const next = observe(state, entity, { fields: null, rev: 0 });
  return { ...next, ops: [...next.ops, { ...taking(created(next, entity, fields, {}, ports), along), creates: true }] };
}

function edit(state: State, entity: string, wanted: Fields, along: unknown, ports: Ports): State | string {
  const seen = view(state, entity)?.fields;
  if (!seen) return "edit: nothing to edit";
  const patch = keep(wanted, (field, value) => !same(value, seen[field]));
  if (isEmpty(patch) && along === undefined) return state;
  // A new value for a field replaces an earlier draft of that field.
  const ops = state.ops.flatMap(op => op.entity !== entity || isActive(op) ? [op] : without(op, patch, along));
  const last = ops.findLast(op => op.entity === entity && isActive(op));
  if (!last || last.state !== "queued" || last.attempts > 0 || !last.patch || last.madeBy !== ports.madeBy) {
    return { ...state, ops: [...ops, taking(created(state, entity, patch, pick(seen, patch), ports), along)] };
  }
  if (last.creates) return put({ ...state, ops }, { ...taking(last, along), patch: { ...last.patch, ...patch } });
  const was = { ...pick(seen, patch), ...last.was };
  // A value put back before it was ever sent is no longer a change.
  const merged = keep({ ...last.patch, ...patch }, (field, value) => !same(value, was[field]));
  const joined = { ...taking(last, along), patch: merged, was: pick(was, merged) };
  return {
    ...state,
    ops: ops.flatMap(op => op !== last ? [op] : isNothing(joined) ? [] : [joined]),
  };
}

/**
 * Deleting takes the person's own drafts and edits that were never sent off the
 * list. It keeps them, because they come back when the delete is not taken.
 */
function remove(state: State, entity: string, ports: Ports): State | string {
  const seen = view(state, entity)?.fields;
  if (!seen) return "remove: nothing to delete";
  const replaced = state.ops.filter(op => op.entity === entity && !isSent(op));
  const sent = { ...state, ops: state.ops.filter(op => !replaced.includes(op)) };
  // The server has never heard of it.
  if (replaced.some(op => op.creates && isActive(op))) return sent;
  // An unsent edit may cover a newer value that the person has not seen.
  const covered = replaced.filter(isActive).map(op => op.was);
  const was: Fields = Object.assign({}, view(sent, entity)!.fields, ...covered);
  const op = { ...created(state, entity, null, was, ports), replaced: replaced.filter(item => item.patch) };
  return { ...state, ops: [...sent.ops, op] };
}

function isSent(op: Op) {
  return isActive(op) && op.attempts > 0;
}

function observe(state: State, entity: string, document: Document): State {
  const known = state.documents[entity];
  if (known && !replaces(document, known)) return state;
  return { ...state, documents: { ...state.documents, [entity]: document } };
}

/** The server holds another revision than the one this change was made on. */
function rebase(state: State, op: Op, ports: Ports, reason: string | null): State {
  const current = state.documents[op.entity]!;
  // It is already there: this very change was saved and its answer was lost.
  // So was a create whenever its ID is known: nobody else makes that ID.
  if (op.creates ? current.rev > op.baseRev : contains(current, op.patch)) return put(state, { ...op, acceptedRev: current.rev, state: "accepted" });
  if (!current.fields) return fail(state, op, "gone", reason);
  if (op.rebases >= MAX_REBASES || overlaps(op, current.fields)) return fail(state, op, "conflict", null);
  return put(state, {
    ...renewed(op, ports),
    failures: op.failures,
    rebases: op.rebases + 1,
    was: op.patch ? pick(current.fields, op.patch) : current.fields,
  });
}

/**
 * Take a change out of the view and keep it as a draft. Later unsent values of
 * the same fields were built on it, so they join the draft; the rest go on.
 * What goes along stays with its own change, and only the newest is kept.
 * A delete gives back the edits it replaced, and they go on too. Nothing goes on
 * without the create it was built on.
 * A later change of another program version is not mixed in: it goes on whole,
 * and the draft keeps only what that one does not set anew.
 */
function fail(state: State, op: Op, into: "conflict" | "gone" | "refused", reason: string | null): State {
  const at = state.ops.indexOf(op);
  const before = state.ops.slice(0, at);
  const after = state.ops.slice(at + 1);
  let draft: Op = { ...op, reason, replaced: [], state: into };
  const typedOver = op.patch;
  if (!typedOver) return { ...state, ops: [...before, draft, ...op.replaced, ...after] };
  const join = (item: Op): Op[] => {
    if (item.entity !== op.entity || !isActive(item) || !item.patch) return [item];
    if (item.madeBy !== op.madeBy && !op.creates) {
      const { was } = draft;
      draft = without(draft, item.patch, item.along)[0] ?? { ...alone(draft), patch: {}, was: {} };
      return [{ ...item, was: { ...item.was, ...pick(was, keep(item.patch, field => field in was)) } }];
    }
    const rest = op.creates ? [] : without(item, typedOver);
    if (item.along !== undefined) draft = rest.length ? alone(draft) : taking(draft, item.along);
    draft = { ...draft, madeBy: item.madeBy, patch: { ...draft.patch, ...keep(item.patch, field => op.creates || field in typedOver) } };
    return rest;
  };
  const later = after.flatMap(join);
  const removal = later.find(item => item.entity === op.entity && isActive(item) && !item.patch);
  if (!removal) return { ...state, ops: [...before, ...(isNothing(draft) ? [] : [draft]), ...later] };
  // The person deleted the entity after this edit, so the draft has a use only
  // if the delete is not taken either.
  const replaced = removal.replaced.flatMap(join);
  const joined = { ...removal, replaced: [...(isNothing(draft) ? [] : [draft]), ...replaced], was: { ...removal.was, ...op.was } };
  return put({ ...state, ops: [...before, ...later] }, joined);
}

/** Drop what a document already shows. */
function settle(state: State): State {
  const ops = state.ops.filter(op => op.acceptedRev === null || op.acceptedRev > (state.documents[op.entity]?.rev ?? -1));
  return ops.length === state.ops.length ? state : { ...state, ops };
}

/** Send the next change of every entity that has no request open; what is over the limit goes when an answer comes. */
function send(state: State, effects: Effect[], atOnce = Infinity): State {
  if (state.paused) return state;
  let next = state;
  for (;;) {
    const busy = new Set(next.ops.filter(op => op.state === "sending" || op.state === "unanswered").map(op => op.entity));
    const op = next.ops.find(item => item.state === "queued" && !busy.has(item.entity));
    if (!op || next.ops.filter(item => item.state === "sending").length >= atOnce) return next;
    if (op.attempts === 0 && !op.creates) {
      const under = saved(next, op.entity);
      if (!under.fields) {
        next = op.patch ? fail(next, op, "gone", null) : drop(next, op);
        continue;
      }
      if (overlaps(op, under.fields)) {
        next = fail(next, op, "conflict", null);
        continue;
      }
      next = put(next, { ...op, attempts: 1, baseRev: under.rev, state: "sending" });
    } else {
      next = put(next, { ...op, attempts: op.attempts + 1, state: "sending" });
    }
    const { baseRev, entity, key, patch } = next.ops.find(item => item.id === op.id)!;
    effects.push({ request: { baseRev, entity, key, patch }, type: "send" });
  }
}

/** What the server holds as far as its answers tell: document + accepted. */
function saved(state: State, entity: string): Document {
  const document = state.documents[entity]!;
  let { fields, rev } = document;
  for (const op of state.ops) {
    if (op.entity !== entity || op.acceptedRev === null || op.acceptedRev <= document.rev) continue;
    fields = op.patch && (fields || op.creates) ? { ...fields, ...op.patch } : null;
    rev = Math.max(rev, op.acceptedRev);
  }
  return { fields, rev };
}

function created(state: State, entity: string, patch: Fields | null, was: Fields, ports: Ports): Op {
  const key = ports.key();
  return {
    acceptedRev: null,
    attempts: 0,
    baseRev: state.documents[entity]!.rev,
    creates: false,
    entity,
    failures: 0,
    id: key,
    key,
    madeBy: ports.madeBy,
    notBefore: 0,
    patch,
    reason: null,
    rebases: 0,
    replaced: [],
    restsFrom: 0,
    retryAt: 0,
    signalled: false,
    since: ports.now(),
    state: "queued",
    was,
  };
}

/** A changed body needs a new key: the server refuses a known key with one. */
function renewed(op: Op, ports: Ports): Op {
  return { ...op, attempts: 0, failures: 0, key: ports.key(), reason: null, since: ports.now(), state: "queued" };
}

function put(state: State, op: Op): State {
  return { ...state, ops: state.ops.map(item => item.id === op.id ? op : item) };
}

function drop(state: State, op: Op): State {
  return { ...state, ops: state.ops.filter(item => item.id !== op.id) };
}

/** The change with this along; without a new one it keeps what it has. */
function taking(op: Op, along: unknown): Op {
  return along === undefined ? op : { ...op, along };
}

function alone({ along: _, ...op }: Op): Op {
  return op;
}

function isNothing({ along, patch }: Op) {
  return patch !== null && isEmpty(patch) && along === undefined;
}

/** The change without what is chosen anew, or nothing when that leaves none of it. */
function without(op: Op, fields: Fields, along?: unknown): Op[] {
  if (!op.patch) return [];
  const patch = keep(op.patch, field => !(field in fields));
  const rest = { ...(along === undefined ? op : alone(op)), patch, was: pick(op.was, patch) };
  return isNothing(rest) ? [] : [rest];
}

/** Did someone else change a field this change touches, to another value? */
function overlaps(op: Op, current: Fields) {
  const fields = op.patch ? Object.keys(op.patch) : Object.keys({ ...op.was, ...current });
  return fields.some(field =>
    !same(op.was[field], current[field]) && !(op.patch && same(op.patch[field], current[field])));
}

/** Does the document say what this change wants? */
export function contains(document: Document, patch: Fields | null) {
  if (!patch || !document.fields) return !patch && !document.fields;
  return Object.entries(patch).every(([field, value]) => same(value, document.fields![field]));
}

export function isEmpty(fields: Fields) {
  return Object.keys(fields).length === 0;
}

function keep(fields: Fields, test: (field: string, value: unknown) => boolean): Fields {
  return Object.fromEntries(Object.entries(fields).filter(([field, value]) => test(field, value)));
}

function pick(fields: Fields, like: Fields): Fields {
  return Object.fromEntries(Object.keys(like).map(field => [field, fields[field]]));
}

/** Equality of JSON values; an absent key equals an undefined one. */
function same(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (typeof left !== "object" || typeof right !== "object" || !left || !right) return false;
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  const one = left as Fields;
  const two = right as Fields;
  return Object.keys({ ...one, ...two }).every(key => same(one[key], two[key]));
}
