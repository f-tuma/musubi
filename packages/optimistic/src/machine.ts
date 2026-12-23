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

/** A server document at a revision; `fields: null` means it was deleted. */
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
  attempts: number;
  baseRev: number;
  entity: string;
  /** Stable name for the UI. `key` changes when the change is rebased. */
  id: string;
  /** Idempotency key. One key is only ever sent with one body. */
  key: string;
  /** The new values, or `null` to delete the entity. */
  patch: Fields | null;
  reason: string | null;
  rebases: number;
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
}>;

export type Event =
  | Readonly<{ entity: string; patch: Fields; type: "edit" }>
  | Readonly<{ entity: string; type: "remove" }>
  | Readonly<{ document: Document; entity: string; type: "observed" }>
  | Readonly<{ key: string; rev: number; type: "accepted" }>
  | Readonly<{ current: Document; key: string; type: "conflicted" }>
  | Readonly<{ key: string; reason: string; type: "refused" }>
  /** No answer. `retryAt` is set when the server named a time to come back. */
  | Readonly<{ key: string; retryAt?: number; type: "lost" }>
  /** The network, the app or the server came back, or the person asked. */
  | Readonly<{ type: "resume" }>
  /** "Use mine". */
  | Readonly<{ id: string; type: "insist" }>
  /** "Keep theirs", or the draft was dropped. */
  | Readonly<{ id: string; type: "dismiss" }>;

export type Request = Pick<Op, "baseRev" | "entity" | "key" | "patch">;

export type Effect =
  | Readonly<{ request: Request; type: "send" }>
  | Readonly<{ at: number; type: "wake" }>;

export type Ports = Readonly<{ key: () => string; now: () => number }>;

/** `rejected` names why an event does not apply; the state is then unchanged. */
export type Step = Readonly<{ effects: readonly Effect[]; rejected: string | null; state: State }>;

export const emptyState: State = { documents: {}, ops: [], paused: false };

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
  const base = held && (!known || held.rev >= known.rev) ? held : known;
  if (!base) return undefined;
  let fields = base.fields;
  for (const op of state.ops) {
    if (op.entity !== entity || !isActive(op) || !fields) continue;
    if (op.acceptedRev !== null && op.acceptedRev <= base.rev) continue;
    fields = op.patch && { ...fields, ...op.patch };
  }
  return { fields, rev: base.rev };
}

export function reduce(state: State, event: Event, ports: Ports): Step {
  const next = apply(state, event, ports);
  if (typeof next === "string") return { effects: [], rejected: next, state };
  const effects: Effect[] = [];
  if (event.type === "lost" && event.retryAt !== undefined) effects.push({ at: event.retryAt, type: "wake" });
  return { effects, rejected: null, state: send(settle(next), effects) };
}

function apply(state: State, event: Event, ports: Ports): State | string {
  switch (event.type) {
    case "edit":
      return edit(state, event.entity, event.patch, ports);
    case "remove":
      return remove(state, event.entity, ports);
    case "observed":
      return observe(state, event.entity, event.document);
    case "resume":
      return {
        ...state,
        ops: state.ops.map(op => op.state === "unanswered" ? { ...op, state: "queued" } : op),
        paused: false,
      };
  }
  const op = state.ops.find(item => "key" in event ? item.key === event.key : item.id === event.id);
  if (!op) return `${event.type}: unknown change`;
  if (!(APPLIES[event.type] as readonly OpState[]).includes(op.state)) return `${event.type}: change is ${op.state}`;
  switch (event.type) {
    case "accepted":
      return put(state, { ...op, acceptedRev: event.rev, state: "accepted" });
    case "refused":
      return fail(state, op, "refused", event.reason);
    case "conflicted":
      return rebase(observe(state, op.entity, event.current), op, ports);
    case "lost":
      if (event.retryAt !== undefined) return { ...put(state, { ...op, state: "unanswered" }), paused: true };
      return put(state, { ...op, state: op.attempts < ATTEMPTS_BEFORE_WAITING ? "queued" : "unanswered" });
    case "dismiss":
      return drop(state, op);
    case "insist": {
      if (!view(state, op.entity)?.fields) return "insist: the entity is deleted";
      const under = saved(state, op.entity).fields;
      const mine = { ...renewed(op, ports), rebases: 0, was: op.patch ? pick(under!, op.patch) : under! };
      // It is sent after everything already on its way, so it goes last.
      return { ...state, ops: [...drop(state, op).ops, mine] };
    }
  }
}

function edit(state: State, entity: string, wanted: Fields, ports: Ports): State | string {
  const seen = view(state, entity)?.fields;
  if (!seen) return "edit: nothing to edit";
  const patch = keep(wanted, (field, value) => !same(value, seen[field]));
  if (Object.keys(patch).length === 0) return state;
  // A new value for a field replaces an earlier draft of that field.
  const ops = state.ops.flatMap(op => op.entity !== entity || isActive(op) ? [op] : without(op, patch));
  const last = ops.findLast(op => op.entity === entity && isActive(op));
  if (!last || last.state !== "queued" || last.attempts > 0 || !last.patch) {
    return { ...state, ops: [...ops, created(state, entity, patch, pick(seen, patch), ports)] };
  }
  const was = { ...pick(seen, patch), ...last.was };
  // A value put back before it was ever sent is no longer a change.
  const merged = keep({ ...last.patch, ...patch }, (field, value) => !same(value, was[field]));
  const joined = { ...last, patch: merged, was: pick(was, merged) };
  return {
    ...state,
    ops: ops.flatMap(op => op !== last ? [op] : Object.keys(merged).length ? [joined] : []),
  };
}

/** Deleting replaces the person's own drafts and edits that were never sent. */
function remove(state: State, entity: string, ports: Ports): State | string {
  const seen = view(state, entity)?.fields;
  if (!seen) return "remove: nothing to delete";
  const replaced = state.ops.filter(op => op.entity === entity && !isSent(op));
  const sent = { ...state, ops: state.ops.filter(op => !replaced.includes(op)) };
  // An unsent edit may cover a newer value that the person has not seen.
  const covered = replaced.filter(isActive).map(op => op.was);
  const was: Fields = Object.assign({}, view(sent, entity)!.fields, ...covered);
  return { ...state, ops: [...sent.ops, created(state, entity, null, was, ports)] };
}

function isSent(op: Op) {
  return isActive(op) && op.attempts > 0;
}

function observe(state: State, entity: string, document: Document): State {
  const known = state.documents[entity];
  if (known && known.rev > document.rev) return state;
  return { ...state, documents: { ...state.documents, [entity]: document } };
}

/** The server holds another revision than the one this change was made on. */
function rebase(state: State, op: Op, ports: Ports): State {
  const current = state.documents[op.entity]!;
  // It is already there: this very change was saved and its answer was lost.
  if (contains(current, op.patch)) return put(state, { ...op, acceptedRev: current.rev, state: "accepted" });
  if (!current.fields) return fail(state, op, "gone", null);
  if (op.rebases >= MAX_REBASES || overlaps(op, current.fields)) return fail(state, op, "conflict", null);
  return put(state, {
    ...renewed(op, ports),
    rebases: op.rebases + 1,
    was: op.patch ? pick(current.fields, op.patch) : current.fields,
  });
}

/**
 * Take a change out of the view and keep it as a draft. Later unsent values of
 * the same fields were built on it, so they join the draft; the rest go on.
 */
function fail(state: State, op: Op, into: "conflict" | "gone" | "refused", reason: string | null): State {
  const at = state.ops.indexOf(op);
  let draft: Op = { ...op, reason, state: into };
  let replaced = false;
  const later = state.ops.slice(at + 1).flatMap((item): Op[] => {
    if (item.entity !== op.entity || !isActive(item)) return [item];
    if (!op.patch) return [item];
    if (!item.patch) {
      replaced = true;
      return [{ ...item, was: { ...item.was, ...op.was } }];
    }
    const typedOver = op.patch;
    draft = { ...draft, patch: { ...draft.patch, ...keep(item.patch, field => field in typedOver) } };
    return without(item, op.patch);
  });
  // The person deleted the entity after this edit, so the edit has no use.
  return { ...state, ops: [...state.ops.slice(0, at), ...(replaced ? [] : [draft]), ...later] };
}

/** Drop what a document already shows. */
function settle(state: State): State {
  const ops = state.ops.filter(op => op.acceptedRev === null || op.acceptedRev > (state.documents[op.entity]?.rev ?? -1));
  return ops.length === state.ops.length ? state : { ...state, ops };
}

/** Send the next change of every entity that has no request open. */
function send(state: State, effects: Effect[]): State {
  if (state.paused) return state;
  let next = state;
  for (;;) {
    const busy = new Set(next.ops.filter(op => op.state === "sending" || op.state === "unanswered").map(op => op.entity));
    const op = next.ops.find(item => item.state === "queued" && !busy.has(item.entity));
    if (!op) return next;
    if (op.attempts === 0) {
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
    fields = op.patch && fields && { ...fields, ...op.patch };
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
    entity,
    id: key,
    key,
    patch,
    reason: null,
    rebases: 0,
    since: ports.now(),
    state: "queued",
    was,
  };
}

/** A changed body needs a new key: the server refuses a known key with one. */
function renewed(op: Op, ports: Ports): Op {
  return { ...op, attempts: 0, key: ports.key(), reason: null, since: ports.now(), state: "queued" };
}

function put(state: State, op: Op): State {
  return { ...state, ops: state.ops.map(item => item.id === op.id ? op : item) };
}

function drop(state: State, op: Op): State {
  return { ...state, ops: state.ops.filter(item => item.id !== op.id) };
}

/** The change without these fields, or nothing when none are left. */
function without(op: Op, fields: Fields): Op[] {
  if (!op.patch) return [];
  const patch = keep(op.patch, field => !(field in fields));
  return Object.keys(patch).length ? [{ ...op, patch, was: pick(op.was, patch) }] : [];
}

/** Did someone else change a field this change touches, to another value? */
function overlaps(op: Op, current: Fields) {
  const fields = op.patch ? Object.keys(op.patch) : Object.keys({ ...op.was, ...current });
  return fields.some(field =>
    !same(op.was[field], current[field]) && !(op.patch && same(op.patch[field], current[field])));
}

function contains(document: Document, patch: Fields | null) {
  if (!patch || !document.fields) return !patch && !document.fields;
  return Object.entries(patch).every(([field, value]) => same(value, document.fields![field]));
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
