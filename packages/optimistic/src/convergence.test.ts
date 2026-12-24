import assert from "node:assert/strict";
import { test } from "node:test";
import { emptyState, isActive, reduce, unsaved, view, type Document, type Event, type Fields, type Request, type State } from "./machine";

/**
 * Generated orders of the person's actions, someone else's changes, answers
 * (also lost, before or after saving), refusals, pauses, updates of the program and documents that
 * arrive twice, late and out of order. Every typed value is unique, so what the
 * person sees can always be traced to who wrote it and when.
 */
const FIELDS = ["title", "place", "time"] as const;
const FIELDS_BY_NAME = Object.fromEntries(FIELDS.map(field => [field, null]));
const RUNS = 20_000;
const STEPS = 40;

type Typed = { by: "person" | "someone"; entity: string; field: string; madeBy: string; order: number; savedAt: number | null };

function generator(seed: number) {
  let value = seed;
  const next = () => {
    value = (value + 0x6d2b79f5) | 0;
    let mixed = Math.imul(value ^ (value >>> 15), 1 | value);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
  return { chance: (share: number) => next() < share, pick: <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]! };
}

class World {
  readonly random;
  readonly typed = new Map<string, Typed>();
  state: State = emptyState;
  open: Request[] = [];
  /** Documents on their way to the client, delivered in any order. */
  mail: { document: Document; entity: string }[] = [];
  /** What the person made; the server hears of it later or never. */
  readonly made: string[] = [];
  /** Values whose draft the person dropped. */
  readonly dismissed = new Set<unknown>();
  private counter = 0;
  private readonly ports = { key: () => `k${++this.counter}`, madeBy: "1", now: () => ++this.counter, random: () => 0 };
  private readonly server = new Map<string, Document>();
  private readonly receipts = new Map<string, { body: string; rev: number }>();
  /** The newest value of the person that was shown, per entity and field. */
  private readonly shown = new Map<string, string>();
  /** Every value that was ever on the person's screen. */
  private readonly seen = new Set<string>();

  constructor(seed: number) {
    this.random = generator(seed);
    for (const entity of ["a", "b"]) {
      const fields = Object.fromEntries(FIELDS.map(field => [field, this.type("someone", entity, field, 1)]));
      this.server.set(entity, { fields, rev: 1 });
      this.dispatch({ document: this.server.get(entity)!, entity, type: "observed" });
    }
  }

  dispatch(event: Event) {
    const step = reduce(this.state, event, this.ports);
    this.state = step.state;
    for (const effect of step.effects) if (effect.type === "send") this.open.push(effect.request);
    this.look();
    return step.rejected;
  }

  type(by: Typed["by"], entity: string, field: string, savedAt: number | null) {
    const value = `v${++this.counter}`;
    this.typed.set(value, { by, entity, field, madeBy: this.ports.madeBy, order: this.counter, savedAt });
    return value;
  }

  private entities() {
    return ["a", "b", ...this.made];
  }

  person() {
    if (this.made.length < 3 && this.random.chance(0.1)) {
      const entity = `new${this.made.length}`;
      this.made.push(entity);
      const given = this.random.chance(0.5) ? FIELDS : FIELDS.slice(0, 2);
      const fields = Object.fromEntries(given.map(field => [field, this.type("person", entity, field, null)]));
      assert.equal(this.dispatch({ entity, fields, type: "create" }), null);
      return;
    }
    const entity = this.random.pick(this.entities());
    if (this.random.chance(0.06)) {
      if (view(this.state, entity)?.fields) for (const op of this.state.ops) {
        if (op.entity === entity) for (const value of Object.values(op.patch ?? {})) this.dismissed.add(value);
      }
      this.dispatch({ entity, type: "remove" });
      return;
    }
    if (!view(this.state, entity)?.fields) return;
    const fields = FIELDS.filter(() => this.random.chance(0.4));
    this.dispatch({ entity, patch: Object.fromEntries(fields.map(field => [field, this.type("person", entity, field, null)])), type: "edit" });
  }

  someone() {
    const entity = this.random.pick([...this.server.keys()]);
    const { fields, rev } = this.server.get(entity)!;
    if (!fields) return;
    const field = this.random.pick(FIELDS);
    const next = this.random.chance(0.05) ? null : { ...fields, [field]: this.type("someone", entity, field, rev + 1) };
    this.save(entity, next);
  }

  private save(entity: string, fields: Fields | null) {
    const document = { fields, rev: (this.server.get(entity)?.rev ?? 0) + 1 };
    this.server.set(entity, document);
    this.mail.push({ document, entity });
    if (this.random.chance(0.3)) this.mail.push({ document, entity });
    return document.rev;
  }

  /** The server and the network, for one open request. */
  answer(calm: boolean) {
    if (!this.open.length) return;
    const request = this.random.pick(this.open);
    this.open = this.open.filter(item => item !== request);
    const { entity, key } = request;
    if (!calm && this.random.chance(0.15)) return void this.expect({ key, type: "lost" });
    if (!calm && this.random.chance(0.05)) return void this.expect({ key, retryAt: 1, type: "lost" });
    const event = this.serve(request, !calm && this.random.chance(0.1));
    if (!calm && this.random.chance(0.15)) return void this.expect({ key, type: "lost" });
    this.expect(event);
    if (event.type === "accepted" && request.patch === null) this.dispatch({ document: this.server.get(entity)!, entity, type: "observed" });
  }

  private serve({ baseRev, entity, key, patch }: Request, refuse: boolean): Event {
    const body = JSON.stringify([entity, baseRev, patch]);
    const receipt = this.receipts.get(key);
    if (receipt) {
      assert.equal(receipt.body, body, "one key was sent with two bodies");
      // A server that only knows the ID answers with what it has now.
      if (baseRev === 0 && this.random.chance(0.5)) return { current: this.server.get(entity)!, key, type: "conflicted" };
      return { key, rev: receipt.rev, type: "accepted" };
    }
    const current = this.server.get(entity);
    if (!current) {
      assert.ok(baseRev === 0 && patch && FIELDS[0] in patch && FIELDS[1] in patch, "it was changed before it was created whole");
      if (refuse) return { key, reason: "refused", type: "refused" };
      return this.keep(entity, key, body, patch!);
    }
    if (current.rev !== baseRev || !current.fields) return { current, key, type: "conflicted" };
    if (refuse) return { key, reason: "refused", type: "refused" };
    for (const field of Object.keys(patch ?? FIELDS_BY_NAME)) {
      const replaced = current.fields[field] as string | undefined;
      assert.ok(replaced === undefined || this.seen.has(replaced), `${entity}.${field}: a value the person never saw was overwritten`);
    }
    return this.keep(entity, key, body, patch, current.fields);
  }

  private keep(entity: string, key: string, body: string, patch: Fields | null, under: Fields = {}): Event {
    const rev = this.save(entity, patch && { ...under, ...patch });
    for (const value of Object.values(patch ?? {})) this.typed.get(value as string)!.savedAt = rev;
    this.receipts.set(key, { body, rev });
    return { key, rev, type: "accepted" };
  }

  private expect(event: Event) {
    assert.equal(this.dispatch(event), null);
  }

  deliver() {
    if (!this.mail.length) return;
    const letter = this.random.pick(this.mail);
    this.mail.splice(this.mail.indexOf(letter), 1);
    this.dispatch({ ...letter, type: "observed" });
  }

  choose() {
    const op = this.state.ops.find(item => !isActive(item));
    if (!op) return;
    if (this.random.chance(0.2)) {
      for (const value of Object.values(op.patch ?? {})) this.dismissed.add(value);
      return void this.expect({ id: op.id, type: "dismiss" });
    }
    if (op.state !== "gone") this.dispatch({ id: op.id, type: op.state === "conflict" ? "insist" : "retry" });
  }

  /** The program goes on as its next version, with the changes that the earlier one made. */
  update() {
    this.ports.madeBy = String(Number(this.ports.madeBy) + 1);
  }

  /** After every step: the person never sees a value go back in time. */
  private look() {
    for (const op of this.state.ops) if (!op.creates) for (const value of Object.values(op.patch ?? {}))
      assert.equal(this.typed.get(value as string)!.madeBy, op.madeBy, `${op.entity}: a change says that another version made it`);
    for (const entity of this.entities()) {
      const fields = view(this.state, entity)?.fields;
      const ops = this.state.ops.filter(op => op.entity === entity);
      const isDeleted = this.server.get(entity)?.fields === null;
      assert.ok(isDeleted || !ops.some(op => op.state === "gone"), `${entity}: called gone while the server has it or never had it`);
      if (ops.some(op => op.creates && isActive(op))) assert.ok(fields || ops.some(op => !op.patch), `${entity}: made but not shown`);
      if (!this.server.has(entity)) assert.ok(ops.filter(op => !isActive(op)).length <= 1, `${entity}: refused in pieces`);
      if (!fields) continue;
      for (const field of FIELDS) {
        const value = fields[field] as string | undefined;
        if (value === undefined) continue;
        this.seen.add(value);
        const now = this.typed.get(value)!;
        const slot = `${entity}.${field}`;
        const mine = this.shown.get(slot);
        if (now.by === "person") {
          assert.ok(!mine || now.order >= this.typed.get(mine)!.order || !this.isPending(entity, field, mine), `${slot}: an older own value came back`);
          // Not on its way and yet visible: then the server really has it.
          if (!this.isPending(entity, field, value)) assert.notEqual(now.savedAt, null, `${slot}: shown as saved but it is not`);
          this.shown.set(slot, value);
        } else if (mine) {
          const { savedAt } = this.typed.get(mine)!;
          assert.ok(!this.isPending(entity, field, mine), `${slot}: a change on its way is not shown`);
          assert.ok(savedAt === null || now.savedAt! > savedAt, `${slot}: a saved value flashed back to an older one`);
          this.shown.delete(slot);
        }
      }
    }
  }

  private isPending(entity: string, field: string, value: string) {
    return this.state.ops.some(op => op.entity === entity && isActive(op) && op.patch?.[field] === value);
  }

  rest() {
    for (let turn = 0; this.open.length || this.mail.length || unsaved(this.state).length; turn++) {
      assert.ok(turn < 1000, "it never comes to rest");
      this.dispatch({ type: "resume" });
      this.answer(true);
      this.deliver();
    }
    assert.deepEqual(this.state.ops.filter(isActive), []);
    for (const entity of this.made.filter(item => !this.server.has(item))) {
      assert.equal(view(this.state, entity)?.fields, null, `${entity}: shown but never saved`);
      const last = [...this.typed].filter(([, item]) => item.entity === entity).map(([value]) => value).slice(-1)[0]!;
      const kept = this.state.ops.some(op => op.entity === entity && Object.values(op.patch ?? {}).includes(last));
      assert.ok(kept || this.dismissed.has(last), `${entity}: what the person made was neither saved nor kept`);
    }
    for (const [entity, document] of this.server) {
      assert.deepEqual(view(this.state, entity), document, `${entity}: the view is not the server's state`);
      // Unsaved edits of something that is deleted went with it.
      if (!document.fields) continue;
      for (const field of FIELDS) {
        const last = [...this.typed].findLast(([, item]) => item.by === "person" && item.entity === entity && item.field === field);
        if (!last) continue;
        const [value, { savedAt }] = last;
        const kept = this.state.ops.some(op => op.entity === entity && op.patch?.[field] === value);
        assert.ok(savedAt !== null || kept || this.dismissed.has(value), `${entity}.${field}: the last typed value was neither saved nor kept as a draft`);
      }
    }
  }
}

test(`${RUNS} generated orders end in the server's state and lose no edit`, () => {
  const reached = new Set<string>();
  for (let seed = 1; seed <= RUNS; seed++) {
    const world = new World(seed);
    try {
      for (let step = 0; step < STEPS; step++) {
        world.random.pick([
          () => world.person(),
          () => world.person(),
          () => world.someone(),
          () => world.answer(false),
          () => world.answer(false),
          () => world.answer(false),
          () => world.deliver(),
          () => world.deliver(),
          () => world.choose(),
          () => world.dispatch({ type: "resume" }),
          () => world.dispatch({ type: "signal" }),
          () => world.dispatch({ type: "confirmed" }),
          () => world.dispatch({ type: "reconnected" }),
          () => world.dispatch({ type: "wake" }),
          () => world.update(),
        ])();
        for (const op of world.state.ops) reached.add(op.state);
      }
      world.rest();
    } catch (error) {
      throw new Error(`seed ${seed}`, { cause: error });
    }
  }
  // The generator must have been everywhere, or the property says little.
  assert.deepEqual([...reached].sort(), ["accepted", "conflict", "gone", "queued", "refused", "sending", "unanswered"]);
});
