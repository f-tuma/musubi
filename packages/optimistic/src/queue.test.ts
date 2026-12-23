import assert from "node:assert/strict";
import { test } from "node:test";
import { view } from "./machine";
import { createQueue, type Answer } from "./queue";

const START = Date.UTC(2026, 0, 1);

function setup() {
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
    now: () => START + time + set,
    random: () => 0,
    report: error => reported.push(error),
    send: () => new Promise((resolve, reject) => answers.push({ reject, resolve })),
    wake(at, run) {
      const due = at - set - START;
      timers.set(due, run);
      return () => timers.delete(due);
    },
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
