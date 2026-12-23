import { restored, storable, type Document, type Op, type State } from "@musubi/optimistic";
import { ReminderRuleOrInheritSchema, type ReminderRule } from "@musubi/types";
import type { Item } from "./changes";
import { deleteChanges, readChanges, readServerTime, writeChanges, type ChangeRow } from "./changesFile";
import { UnreadableChanges } from "./changesFormat";

export type Account = Readonly<{ email: string; id: string; userId: string }>;

/** What the first request of a change was made from, so that a repeat after a restart is the same. */
export type Asked<T> = Readonly<{
  /** The newest time the server had named before it; nothing when it had named none. */
  at: string | null;
  item: T;
}>;

/** The reminder chosen for an item; `null` takes the one of its calendar. */
export type Reminder = ReminderRule | null;

export type Stored<T> = Readonly<{
  asked: Map<string, Asked<T>>;
  items: Map<string, T>;
  /** By item: chosen together with a change, and set once that is saved. */
  reminders: Map<string, Reminder>;
  state: State;
}>;

/**
 * What one row says; a change needs no other row to be read. The rows of one
 * item say the same about it, since they are written together.
 */
type Content<T> = Readonly<{ asked?: Asked<T>; document: Document; item: T; op: Op; reminder?: Reminder }>;

/** A row as it is on the disk, with what it was made from. */
type Written<T> = Readonly<{ content: string; from: Content<T>; position: number }>;

type Sources<T> = Readonly<{ asked: ReadonlyMap<string, Asked<T>>; items: ReadonlyMap<string, T>; reminders: ReadonlyMap<string, Reminder> }>;

/** One person's changes to one kind of item on the disk. */
export function storedChanges<T extends Item>(account: Account, name: string, parse: (value: unknown) => T) {
  const { email, id: owner } = account;
  let written: ReadonlyMap<string, Written<T>> = new Map();

  const copy = (item: T) => parse(JSON.parse(JSON.stringify(item)));

  function read(rows: ReturnType<typeof readChanges>): Stored<T> {
    const contents = rows.map((row) => JSON.parse(row.content) as Content<unknown>);
    const about = new Map<string, Content<unknown>>();
    for (const [index, content] of contents.entries()) {
      const { document, item, op, reminder } = content;
      const first = about.get(op.entity) ?? content;
      if (rows[index].id !== op.id || JSON.stringify([document, item, reminder]) !== JSON.stringify([first.document, first.item, first.reminder]))
        throw new Error("The stored changes contradict each other.");
      if (op.attempts > 0 && !content.asked) throw new Error("A stored change does not say what it asked for.");
      about.set(op.entity, first);
    }
    const each = <R>(value: (content: Content<unknown>) => R) => new Map([...about].map(([entity, content]) => [entity, value(content)]));
    return {
      asked: new Map(contents.flatMap(({ asked, op }) => asked ? [[op.key, { at: asked.at, item: parse(asked.item) }]] : [])),
      items: each(({ item }) => parse(item)),
      reminders: new Map([...about].flatMap(([entity, { reminder }]) =>
        reminder === undefined ? [] : [[entity, ReminderRuleOrInheritSchema.parse(reminder)]])),
      state: restored({ documents: Object.fromEntries(each(({ document }) => document)), ops: contents.map(({ op }) => op) }),
    };
  }

  const contentOf = (op: Op, { documents }: Pick<State, "documents">, { asked, items, reminders }: Sources<T>): Content<T> => ({
    asked: asked.get(op.key), document: documents[op.entity], item: items.get(op.entity)!, op, reminder: reminders.get(op.entity),
  });

  return {
    load(): Stored<T> | null {
      const rows = readChanges(owner, name);
      if (!rows.length) return null;
      try {
        const stored = read(rows);
        written = new Map(stored.state.ops.map((op, index) => {
          const { content, position } = rows[index];
          return [op.id, { content, from: contentOf(op, stored.state, stored), position }];
        }));
        return stored;
      } catch (cause) {
        throw new UnreadableChanges("The stored changes could not be read.", { cause });
      }
    },

    /**
     * Resolves what the requests of this state are made from and returns when all
     * of it is on the disk. Writes only the changes that are not there as they
     * are. Throws, with the older state still there, when it cannot.
     */
    save(next: State, itemOf: (id: string) => T, reminders: ReadonlyMap<string, Reminder>, before: ReadonlyMap<string, Asked<T>>): Map<string, Asked<T>> {
      const state = storable(next);
      const items = new Map(state.ops.map(({ entity }) => [entity, itemOf(entity)]));
      const asked = new Map(state.ops.filter((op) => op.attempts > 0).map((op) =>
        [op.key, before.get(op.key) ?? { at: readServerTime(owner), item: copy(items.get(op.entity)!) }]));
      const rows = new Map<string, Written<T>>();
      const changed: ChangeRow[] = [];
      let position = 0;
      for (const op of state.ops) {
        const from = contentOf(op, state, { asked, items, reminders });
        const old = written.get(op.id);
        position = Math.max(position + 1, old?.position ?? 0);
        const content = old && isSame(old.from, from) ? old.content : JSON.stringify(from);
        rows.set(op.id, { content, from, position });
        if (content !== old?.content || position !== old.position) changed.push({ content, id: op.id, position, waiting: op.state !== "accepted" });
      }
      const gone = [...written.keys()].filter((id) => !rows.has(id));
      if (changed.length || gone.length) writeChanges({ email, kind: name, owner }, changed, gone);
      written = rows;
      return asked;
    },

    remove() {
      deleteChanges(owner, name);
      written = new Map();
    },
  };
}

/** Made of the very same objects, none of which is ever altered. */
function isSame<T>(one: Content<T>, other: Content<T>) {
  return one.asked === other.asked && one.document === other.document && one.item === other.item && one.op === other.op && one.reminder === other.reminder;
}
