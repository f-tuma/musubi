import assert from "node:assert/strict";
import { test } from "node:test";
import { emptyState, reduce, type Event, type Ports, type State } from "./machine";
import { restored, storable } from "./stored";

function world() {
  let keys = 0;
  const ports: Ports = { key: () => `k${++keys}`, madeBy: "1", now: () => 5, random: () => 0 };
  let state: State = emptyState;
  const does = (...events: Event[]) => {
    for (const event of events) {
      const step = reduce(state, event, ports);
      assert.equal(step.rejected, null);
      state = step.state;
    }
    return state;
  };
  does({ document: { fields: { title: "old" }, rev: 1 }, entity: "e", type: "observed" });
  return { does, ports };
}
const reopened = (state: State) => restored(JSON.parse(JSON.stringify(storable(state))));

test("a request that was out is asked for again with its key, and only after resume", () => {
  const { does, ports } = world();
  const before = does({ entity: "e", patch: { title: "mine" }, type: "edit" }, { entity: "e", patch: { title: "later" }, type: "edit" });
  const after = reopened(before);
  assert.deepEqual(after.ops.map(op => [op.key, op.state, op.attempts]), [["k1", "unanswered", 1], ["k2", "queued", 0]]);
  assert.equal(after.paused, true);
  const { effects } = reduce(after, { type: "resume" }, ports);
  assert.deepEqual(effects, [{ request: { baseRev: 1, entity: "e", key: "k1", patch: { title: "mine" } }, type: "send" }]);
});

test("a restart does not shorten the pause between tries, and only the person ends it", () => {
  const { does, ports } = world();
  const before = does(
    { entity: "e", patch: { title: "mine" }, type: "edit" }, { key: "k1", type: "lost" }, { key: "k1", type: "lost" }, { type: "signal" },
  );
  const after = reopened(before);
  assert.deepEqual([after.ops[0]!.failures, after.ops[0]!.notBefore, after.ops[0]!.signalled], [1, 2_005, true]);
  assert.deepEqual(reduce(after, { type: "wake" }, ports).effects, [{ at: 2_005, type: "wake" }]);
  assert.equal(reduce(after, { type: "wake" }, { ...ports, now: () => 2_005 }).effects[0]!.type, "send");
  assert.equal(reduce(after, { type: "resume" }, ports).effects[0]!.type, "send");
});

test("after a restart only the person asks before the time that the server named", () => {
  const { does, ports } = world();
  const after = reopened(does({ entity: "e", patch: { title: "mine" }, type: "edit" }, { key: "k1", retryAt: 90_000, type: "lost" }));
  assert.deepEqual([after.ops[0]!.retryAt, after.reconnectedAt], [90_000, null]);
  const awake = reduce(after, { type: "wake" }, ports);
  for (const type of ["confirmed", "reconnected"] as const)
    assert.deepEqual(reduce(awake.state, { type }, ports).effects, [{ at: 90_000, type: "wake" }]);
  assert.equal(reduce(awake.state, { type: "resume" }, ports).effects[0]!.type, "send");
});

test("after a restart under a clock that was set back the same pause starts again, also the one the server named", () => {
  const { does, ports } = world();
  const later = { ...ports, now: () => 5_000_000 };
  let state = does({ entity: "e", patch: { title: "mine" }, type: "edit" }, { key: "k1", type: "lost" });
  state = reduce(state, { key: "k1", retryAt: 5_900_000, type: "lost" }, later).state;
  const after = reopened(state);
  assert.deepEqual([after.ops[0]!.restsFrom, after.ops[0]!.retryAt], [5_000_000, 5_900_000]);
  assert.deepEqual(reduce(after, { type: "wake" }, later).effects, [{ at: 5_900_000, type: "wake" }]);
  assert.deepEqual(reduce(after, { type: "wake" }, { ...ports, now: () => 1_000 }).effects, [{ at: 901_000, type: "wake" }]);
});

test("a saved change is stored only while a later one builds on it", () => {
  const { does } = world();
  does({ entity: "e", patch: { title: "mine" }, type: "edit" }, { entity: "e", patch: { title: "later" }, type: "edit" });
  const both = storable(does({ key: "k1", rev: 2, type: "accepted" }));
  assert.deepEqual(both.ops.map(op => op.key), ["k1", "k2"]);
  const done = storable(does({ key: "k2", rev: 3, type: "accepted" }));
  assert.deepEqual(done, { documents: {}, ops: [] });
});

test("what waits for a decision is kept, and does not stop the rest", () => {
  const { does } = world();
  const after = reopened(does({ entity: "e", patch: { title: "mine" }, type: "edit" }, { key: "k1", reason: "No.", type: "refused" }));
  assert.deepEqual([after.ops[0]!.state, after.ops[0]!.reason, after.paused], ["refused", "No.", false]);
});

test("what goes along with a change is kept, also when it is nothing but `null`", () => {
  const { does } = world();
  const before = does({ along: { minutes: 5 }, entity: "e", patch: { title: "mine" }, type: "edit" }, { along: null, entity: "e", patch: {}, type: "edit" });
  assert.deepEqual(reopened(before).ops.map(op => op.along), [{ minutes: 5 }, null]);
  const without = world().does({ entity: "e", patch: { title: "mine" }, type: "edit" });
  assert.equal("along" in reopened(without).ops[0]!, false);
});

test("anything else than a stored state is an error", () => {
  const { does } = world();
  const good = JSON.parse(JSON.stringify(storable(does({ entity: "e", patch: { title: "mine" }, type: "edit" }))));
  const [op] = good.ops;
  const bad = [
    null, [], {}, { documents: {}, ops: {} }, { ...good, documents: {} }, { ...good, ops: [op, { ...op, id: "other" }] },
    { ...good, ops: [op, { ...op, key: "other" }] }, { ...good, ops: [{ ...op, was: [] }] },
    { ...good, documents: { e: { fields: "x", rev: 1 } } }, { ...good, documents: { e: { fields: null } } },
    ...Object.keys(op).map(name => ({ ...good, ops: [{ ...op, [name]: undefined }] })),
    { ...good, ops: [{ ...op, state: "toString" }] }, { ...good, ops: [{ ...op, attempts: -1 }] },
  ];
  for (const value of bad) assert.throws(() => restored(value), JSON.stringify(value));
  assert.equal(restored(good).ops.length, 1);
});
