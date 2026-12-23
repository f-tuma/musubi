import assert from "node:assert/strict";
import { test } from "node:test";
import { view, type State } from "./machine";
import { createQueue, type Answer, type QueuePorts } from "./queue";

function setup(more: Partial<QueuePorts> = {}) {
  const answers: { reject: (error: Error) => void; resolve: (answer: Answer) => void }[] = [];
  const reported: unknown[] = [];
  const timers = new Map<number, () => void>();
  let keys = 0;
  let time = 0;
  const queue = createQueue({
    key: () => `k${++keys}`,
    now: () => time,
    random: () => 0,
    report: error => reported.push(error),
    send: () => new Promise((resolve, reject) => answers.push({ reject, resolve })),
    wake(at, run) {
      timers.set(at, run);
      return () => timers.delete(at);
    },
    ...more,
  });
  const seen: unknown[] = [];
  queue.dispatch({ document: { fields: { title: "old" }, rev: 1 }, entity: "e", type: "observed" });
  queue.subscribe(() => seen.push(view(queue.getState(), "e")?.fields?.title));
  /** The timer that is set for a time runs at that time. */
  const reach = (at: number) => { time = at; timers.get(at)!(); };
  return { answers, queue, reach, reported, seen };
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
  answers[0]!.resolve({ retryAt: 30, type: "lost" });
  await answered();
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
  answers[0]!.resolve({ retryAt: 30, type: "lost" });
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
