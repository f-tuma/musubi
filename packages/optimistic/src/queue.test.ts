import assert from "node:assert/strict";
import { test } from "node:test";
import { view } from "./machine";
import { createQueue, type Answer } from "./queue";

function setup() {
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
