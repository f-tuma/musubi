import assert from "node:assert/strict";
import { test } from "node:test";
import { view, type State } from "./machine";
import { createQueue, type Answer, type QueuePorts } from "./queue";

const START = Date.UTC(2026, 0, 1);

function setup(more: Partial<QueuePorts> = {}) {
  const answers: { reject: (error: Error) => void; resolve: (answer: Answer) => void }[] = [];
  const reported: unknown[] = [];
  const timers = new Map<number, () => void>();
  let keys = 0;
  let time = 0;
  /** How far the clock was set from the time that ran. */
  let set = 0;
  const queue = createQueue({
    elapsed: () => time,
    key: () => `k${++keys}`,
    madeBy: "1",
    now: () => START + time + set,
    random: () => 0,
    report: error => reported.push(error),
    send: () => new Promise((resolve, reject) => answers.push({ reject, resolve })),
    wake(at, run) {
      const due = at - set - START;
      timers.set(due, run);
      return () => timers.delete(due);
    },
    ...more,
  });
  const seen: unknown[] = [];
  queue.dispatch({ document: { fields: { title: "old" }, rev: 1 }, entity: "e", type: "observed" });
  queue.subscribe(() => seen.push(view(queue.getState(), "e")?.fields?.title));
  /** Time runs to `at`; every timer that is due by then runs. */
  const reach = (at: number) => {
    time = at;
    for (const [due, run] of [...timers]) {
      if (due > at) continue;
      timers.delete(due);
      run();
    }
  };
  const setClock = (by: number) => { set += by; };
  return { answers, queue, reach, reported, seen, setClock };
}
const answered = () => new Promise<void>(resolve => setImmediate(resolve));

test("the saved document and its change trade places in one notification", async () => {
  const { answers, queue, seen } = setup();
  queue.dispatch({ entity: "e", patch: { title: "mine" }, type: "edit" });
  assert.deepEqual(seen, ["mine"]);
  answers[0]!.resolve({ document: { fields: { title: "Mine, tidied" }, rev: 2 }, rev: 2, type: "accepted" });
  await answered();
  assert.deepEqual(seen, ["mine", "Mine, tidied"]);
  assert.deepEqual(queue.getState().ops, []);
});

test("a fault in the program is reported and never drops the change", async () => {
  const { answers, queue, reported } = setup();
  queue.dispatch({ entity: "e", patch: { title: "mine" }, type: "edit" });
  answers[0]!.reject(new Error("bug"));
  await answered();
  assert.equal(reported.length, 1);
  assert.equal(answers.length, 2);
  assert.equal(view(queue.getState(), "e")?.fields?.title, "mine");
});

test("the queue goes on at the time the server named", async () => {
  const { answers, queue, reach } = setup();
  queue.dispatch({ entity: "e", patch: { title: "mine" }, type: "edit" });
  answers[0]!.resolve({ retryAt: START + 30, type: "lost" });
  await answered();
  reach(29);
  assert.equal(answers.length, 1);
  reach(30);
  assert.equal(answers.length, 2);
});

test("an answer after the queue stopped is ignored", async () => {
  const { answers, queue, reported, seen } = setup();
  queue.dispatch({ entity: "e", patch: { title: "mine" }, type: "edit" });
  queue.stop();
  answers[0]!.resolve({ rev: 2, type: "accepted" });
  await answered();
  assert.deepEqual([seen, reported], [["mine"], []]);
  assert.ok(queue.dispatch({ type: "resume" }));
});

test("a state is saved before it is shown and before its request goes out", async () => {
  const order: string[] = [];
  const { queue } = setup({
    save: state => order.push(`save ${state.ops.map(op => `${op.state} ${op.attempts}`)}`),
    send: () => { order.push("send"); return new Promise(() => {}); },
  });
  queue.subscribe(() => order.push("show"));
  order.length = 0;
  queue.dispatch({ entity: "e", patch: { title: "mine" }, type: "edit" });
  assert.deepEqual(order, ["save sending 1", "show", "send"]);
});

test("a change that cannot be saved is not made", () => {
  let full = false;
  const { answers, queue, seen } = setup({ save: () => { if (full) throw new Error("full"); } });
  full = true;
  assert.throws(() => queue.dispatch({ entity: "e", patch: { title: "mine" }, type: "edit" }), /full/);
  assert.deepEqual([queue.getState().ops, answers.length, seen], [[], 0, []]);
});

test("an answer that cannot be saved still counts, and nothing more is sent before a save works", async () => {
  let full = false;
  const { answers, queue, reach, reported } = setup({ save: () => { if (full) throw new Error("full"); } });
  queue.dispatch({ entity: "e", patch: { title: "mine" }, type: "edit" });
  queue.dispatch({ entity: "e", patch: { title: "later" }, type: "edit" });
  full = true;
  answers[0]!.resolve({ rev: 2, type: "accepted" });
  await answered();
  assert.deepEqual([answers.length, reported.length, queue.getState().paused], [1, 1, true]);
  assert.equal(view(queue.getState(), "e")?.fields?.title, "later");
  reach(32_000);
  assert.deepEqual([answers.length, reported.length], [1, 2]);
  full = false;
  reach(64_000);
  assert.equal(answers.length, 2);
});

test("a time that comes while nothing can be saved is reported, not thrown", async () => {
  let full = false;
  const { answers, queue, reach, reported } = setup({ save: () => { if (full) throw new Error("full"); } });
  queue.dispatch({ entity: "e", patch: { title: "mine" }, type: "edit" });
  answers[0]!.resolve({ retryAt: START + 30, type: "lost" });
  await answered();
  full = true;
  reach(30);
  assert.deepEqual([answers.length, reported.length, queue.getState().ops.length], [1, 1, 1]);
});

test("a queue goes on from a saved state with the same key", async () => {
  let saved: State | undefined;
  const first = setup({ save: state => { saved = state; } });
  first.queue.dispatch({ entity: "e", patch: { title: "mine" }, type: "edit" });
  first.queue.stop();
  const keys: string[] = [];
  const initial = { ...saved!, ops: saved!.ops.map(op => ({ ...op, state: "unanswered" as const })), paused: true };
  const next = setup({ initial, send: request => { keys.push(request.key); return new Promise(() => {}); } });
  assert.deepEqual(keys, []);
  next.queue.dispatch({ type: "resume" });
  assert.deepEqual(keys, [saved!.ops[0]!.key]);
});

test("a missing item keeps the reason that came with the answer", async () => {
  const { answers, queue } = setup();
  queue.dispatch({ entity: "e", patch: { title: "mine" }, type: "edit" });
  answers[0]!.resolve({ current: { fields: null, rev: 2 }, reason: "It was deleted.", type: "conflicted" });
  await answered();
  const [op] = queue.getState().ops;
  assert.deepEqual([op!.state, op!.reason], ["gone", "It was deleted."]);
});

test("a clock that is set, back or ahead, makes no pause longer than it is", async () => {
  const hour = 3_600_000;
  for (const jumps of [[-hour], [-500], [hour], [hour, -hour], [-hour, hour, -hour]]) {
    const { answers, queue, reach, setClock } = setup();
    queue.dispatch({ entity: "e", patch: { title: "mine" }, type: "edit" });
    for (const answer of [0, 1]) {
      answers[answer]!.resolve({ type: "lost" });
      await answered();
    }
    queue.dispatch({ type: "signal" });
    for (const by of jumps) {
      setClock(by);
      // The second event sees the same clock as the first.
      for (let event = 0; event < 2; event++) {
        queue.dispatch({ document: { fields: { title: "old" }, rev: 1 }, entity: "e", type: "observed" });
      }
    }
    // Only a clock that jumped ahead may end the pause early.
    if (jumps.every(by => by < 0)) {
      reach(1_999);
      assert.equal(answers.length, 2, jumps.join());
    }
    reach(2_000);
    assert.equal(answers.length, 3, jumps.join());
  }
});

test("a clock set back once, unseen until the timer runs, does not start the pause again", async () => {
  const { answers, queue, reach, setClock } = setup();
  queue.dispatch({ entity: "e", patch: { title: "mine" }, type: "edit" });
  for (const answer of [0, 1]) {
    answers[answer]!.resolve({ type: "lost" });
    await answered();
  }
  queue.dispatch({ type: "signal" });
  setClock(-3_600_000);
  reach(1_999);
  assert.equal(answers.length, 2);
  reach(2_000);
  assert.equal(answers.length, 3);
});

test("a pause that was set while the clock was ahead goes on when the clock is right again", async () => {
  const { answers, queue, reach, setClock } = setup();
  setClock(3_600_000);
  queue.dispatch({ entity: "e", patch: { title: "mine" }, type: "edit" });
  for (const answer of [0, 1]) {
    answers[answer]!.resolve({ type: "lost" });
    await answered();
  }
  queue.dispatch({ type: "signal" });
  reach(1_000);
  setClock(-3_600_000);
  queue.dispatch({ type: "signal" });
  reach(1_999);
  assert.equal(answers.length, 2);
  reach(2_000);
  assert.equal(answers.length, 3);
});

test("a clock that runs a little slow moves no change until it is a second behind, and then all of it once", () => {
  const { queue, setClock } = setup();
  for (const entity of ["a", "b"]) queue.dispatch({ entity, fields: { title: entity }, type: "create" });
  const before = queue.getState().ops;
  const tick = (by: number) => {
    setClock(by);
    queue.dispatch({ document: { fields: { title: "old" }, rev: 1 }, entity: "e", type: "observed" });
    return queue.getState().ops;
  };
  for (let behind = 1; behind < 1_000; behind++) assert.ok(tick(-1).every((op, index) => op === before[index]), `${behind} ms`);
  const moved = tick(-1);
  assert.deepEqual(moved.map(op => op.since), before.map(op => op.since - 1_000));
  assert.ok(tick(-1).every((op, index) => op === moved[index]));
});

test("a clock that runs slow never brings the time the server named forward, for everything or for one account", async () => {
  // How far it is behind before the answer, right after it, and later.
  for (const named of ["retryAt", "waitsUntil"] as const)
  for (const [before, after, later] of [[0, 0, 1_100], [500, 0, 0], [0, 0, 900], [900, 0, 200], [999, 0, 1], [0, 500, 600], [900, 300, 800]] as const) {
    const { answers, queue, reach, setClock } = setup();
    const look = () => queue.dispatch({ type: "signal" });
    queue.dispatch({ entity: "e", patch: { title: "mine" }, type: "edit" });
    setClock(-before);
    answers[0]!.resolve({ [named]: START - before + 10_000, type: "lost" });
    await answered();
    setClock(-after);
    look();
    reach(1_000);
    setClock(-later);
    look();
    const now = START + 1_000 - before - after - later;
    const dueAt = 1_000 + queue.getState().ops[0]!.retryAt - now;
    assert.ok(dueAt >= 10_000 && dueAt < 11_000, `${named} ${[before, after, later]}: ${dueAt}`);
  }
});

test("a clock set back while nothing can be saved is told again", async () => {
  let full = false;
  const { answers, queue, reach, setClock } = setup({ save: () => { if (full) throw new Error("full"); } });
  queue.dispatch({ entity: "e", patch: { title: "mine" }, type: "edit" });
  answers[0]!.resolve({ retryAt: START + 60_000, type: "lost" });
  await answered();
  reach(10_000);
  setClock(-5_000);
  full = true;
  assert.throws(() => queue.dispatch({ entity: "e", patch: { title: "later" }, type: "edit" }), /full/);
  full = false;
  queue.dispatch({ type: "signal" });
  assert.equal(queue.getState().ops[0]!.retryAt, START + 55_000);
});
