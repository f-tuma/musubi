import { emptyState, isActive, type Document, type Fields, type Op, type OpState, type State } from "./machine";

const STATES: Record<OpState, true> = {
  accepted: true, conflict: true, gone: true, queued: true, refused: true, sending: true, unanswered: true,
};

/**
 * What has to outlive the program: every change that the server is not known to
 * have, and the documents under them. A saved change stays only while a later
 * one on the same entity builds on it. Who stores it also stores in which form it
 * is: `restored` reads only what this version of the program would write.
 */
export function storable({ documents, ops }: State): Pick<State, "documents" | "ops"> {
  const open = new Set(ops.filter(op => op.state !== "accepted").map(op => op.entity));
  return {
    documents: Object.fromEntries(Object.entries(documents).filter(([entity]) => open.has(entity))),
    ops: ops.filter(op => open.has(op.entity)),
  };
}

/**
 * The state to go on from after a restart. Nothing is sent before `wake`, which
 * keeps the pauses between tries and the time that the server named, or `resume`;
 * `confirmed` and `reconnected` count only after that. A request that was out may have
 * been saved, so its key is asked for again.
 * Throws when the value is not a stored state: a change is never dropped unseen.
 */
export function restored(value: unknown): State {
  const { documents, ops } = object(value, "state");
  const known = Object.fromEntries(Object.entries(object(documents, "documents")).map(([entity, item]) => [entity, readDocument(item)]));
  const read = array(ops, "ops").map(readOp);
  for (const { entity } of read) if (!Object.hasOwn(known, entity)) throw new Error("A stored change has no document.");
  if (new Set(read.map(op => op.id)).size !== read.length || new Set(read.map(op => op.key)).size !== read.length)
    throw new Error("Two stored changes have the same key.");
  if (!read.length) return emptyState;
  return { documents: known, ops: read.map(op => ({
    ...op, state: op.state === "sending" ? "unanswered" : op.state,
  })), paused: read.some(isActive), reconnectedAt: null };
}

function readDocument(value: unknown): Document {
  const { fields, rev } = object(value, "document");
  return { fields: orNull(fields, item => object(item, "fields")), rev: whole(rev, "rev") };
}

function readOp(value: unknown): Op {
  const op = object(value, "op");
  if (typeof op.state !== "string" || !Object.hasOwn(STATES, op.state)) throw wrong("state");
  if (typeof op.creates !== "boolean") throw wrong("creates");
  if (typeof op.signalled !== "boolean") throw wrong("signalled");
  return {
    acceptedRev: orNull(op.acceptedRev, item => whole(item, "acceptedRev")),
    // What it is, only the caller can check.
    ...(op.along !== undefined && { along: op.along }),
    attempts: whole(op.attempts, "attempts"),
    baseRev: whole(op.baseRev, "baseRev"),
    creates: op.creates,
    entity: text(op.entity, "entity"),
    failures: whole(op.failures, "failures"),
    id: text(op.id, "id"),
    key: text(op.key, "key"),
    madeBy: text(op.madeBy, "madeBy"),
    notBefore: whole(op.notBefore, "notBefore"),
    patch: orNull(op.patch, item => object(item, "patch")),
    reason: orNull(op.reason, item => text(item, "reason")),
    rebases: whole(op.rebases, "rebases"),
    replaced: array(op.replaced, "replaced").map(readOp),
    restsFrom: whole(op.restsFrom, "restsFrom"),
    retryAt: whole(op.retryAt, "retryAt"),
    signalled: op.signalled,
    since: whole(op.since, "since"),
    state: op.state as OpState,
    was: object(op.was, "was"),
  };
}

const wrong = (name: string) => new Error(`A stored change has no valid ${name}.`);

function orNull<T>(value: unknown, read: (value: unknown) => T): T | null {
  return value === null ? null : read(value);
}

function object(value: unknown, name: string): Fields {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw wrong(name);
  return value as Fields;
}

function array(value: unknown, name: string): readonly unknown[] {
  if (!Array.isArray(value)) throw wrong(name);
  return value;
}

function text(value: unknown, name: string): string {
  if (typeof value !== "string") throw wrong(name);
  return value;
}

function whole(value: unknown, name: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw wrong(name);
  return value as number;
}
