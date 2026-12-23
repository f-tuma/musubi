import { restored, storable, type State } from "@musubi/optimistic";
import type { Item } from "./changes";
import { deleteQueue, readQueue, readServerTime, writeQueue } from "./changesFile";

export type Account = Readonly<{ email: string; id: string; userId: string }>;

/** What the first request of a change was made from, so that a repeat after a restart is the same. */
export type Asked<T> = Readonly<{
  /** The newest time the server had named before it; nothing when it had named none. */
  at: string | null;
  item: T;
}>;

export type Stored<T> = Readonly<{ asked: Map<string, Asked<T>>; items: Map<string, T>; state: State }>;

/** The stored changes are there and make no sense. They stay until the person decides. */
export class UnreadableChanges extends Error {}

type Content = Readonly<{ asked: Record<string, Asked<unknown>>; items: Record<string, unknown>; state: unknown }>;

/** One person's changes to one kind of item on the disk. */
export function storedChanges<T extends Item>(account: Account, name: string, parse: (value: unknown) => T) {
  const { email, id: owner } = account;
  let written: string | null = null;

  const copy = (item: T) => parse(JSON.parse(JSON.stringify(item)));

  function read(content: string): Stored<T> {
    const { asked, items, state } = JSON.parse(content) as Content;
    const stored = {
      asked: new Map(Object.entries(asked).map(([key, { at, item }]) => [key, { at, item: parse(item) }])),
      items: new Map(Object.entries(items).map(([id, item]) => [id, parse(item)])),
      state: restored(state, Date.now()),
    };
    for (const op of stored.state.ops)
      if (!stored.items.has(op.entity) || (op.attempts > 0 && !stored.asked.has(op.key))) throw new Error("A stored change has no item.");
    return stored;
  }

  return {
    load(): Stored<T> | null {
      const row = readQueue(owner, name);
      if (!row) return null;
      written = row.content;
      try {
        return read(row.content);
      } catch (cause) {
        throw new UnreadableChanges("The stored changes could not be read.", { cause });
      }
    },

    /**
     * Resolves what the requests of this state are made from and returns when all
     * of it is on the disk. Throws, with the older state still there, when it is not.
     */
    save(next: State, itemOf: (id: string) => T, before: ReadonlyMap<string, Asked<T>>): Map<string, Asked<T>> {
      const { documents, ops } = storable(next);
      const asked = new Map(ops.filter((op) => op.attempts > 0).map((op) =>
        [op.key, before.get(op.key) ?? { at: readServerTime(owner), item: copy(itemOf(op.entity)) }]));
      if (!ops.length) {
        if (written !== null) deleteQueue(owner, name);
        written = null;
        return asked;
      }
      const items = Object.fromEntries(ops.map(({ entity }) => [entity, itemOf(entity)]));
      const content = JSON.stringify({ asked: Object.fromEntries(asked), items, state: { documents, ops } });
      if (content !== written) writeQueue(owner, name, { content, count: ops.filter((op) => op.state !== "accepted").length, email });
      written = content;
      return asked;
    },

    remove() {
      deleteQueue(owner, name);
      written = null;
    },
  };
}
