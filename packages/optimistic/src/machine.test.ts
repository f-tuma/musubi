import assert from "node:assert/strict";
import { test } from "node:test";
import { emptyState, reduce, unsaved, view, type Document, type Event, type Fields, type OpState, type Request, type State } from "./machine";

/** Drives the machine and keeps what it asked to send. */
function world(fields: Fields = { color: "red", place: "Brno", title: "old" }) {
  let state: State = emptyState;
  let clock = 0;
  let skipped = 0;
  let keys = 0;
  const sent: Request[] = [];
  const wakes: number[] = [];
  const ports = { key: () => `k${++keys}`, madeBy: "1", now: () => ++clock + skipped, random: () => 0 };
  const self = {
    does(event: Event) {
      const step = reduce(state, event, ports);
      assert.equal(step.rejected, null);
      state = step.state;
      for (const effect of step.effects) {
        if (effect.type === "send") sent.push(effect.request);
        else wakes.push(effect.at);
      }
      return self;
    },
    edit: (patch: Fields, along?: unknown) => self.does({ along, entity: "e", patch, type: "edit" }),
    observed: (rev: number, value: Fields | null) => self.does({ document: { fields: value, rev }, entity: "e", type: "observed" }),
    later: (ms: number) => (skipped += ms, self),
    updated: () => (ports.madeBy = "2", self),
    ops: () => state.ops.map(({ patch, state: at }) => [at, patch]),
    ports,
    remove: () => self.does({ entity: "e", type: "remove" }),
    sees: (held?: Document) => view(state, "e", held)?.fields,
    sent,
    get state() { return state; },
    wakes,
  };
  return self.observed(1, fields);
}

const server = { color: "red", place: "Brno", title: "old" };

/** One change in each state, reached only through events. */
const reach: Record<OpState, () => ReturnType<typeof world>> = {
  accepted: () => world().edit({ title: "mine" }).does({ key: "k1", rev: 2, type: "accepted" }),
  conflict: () => world().edit({ title: "mine" }).does({ current: { fields: { ...server, title: "theirs" }, rev: 2 }, key: "k1", type: "conflicted" }),
  gone: () => world().edit({ title: "mine" }).does({ current: { fields: null, rev: 2 }, key: "k1", type: "conflicted" }),
  queued: () => {
    const paused = world();
    paused.does({ document: { fields: server, rev: 1 }, entity: "other", type: "observed" })
      .does({ entity: "other", patch: { title: "x" }, type: "edit" })
      .does({ key: "k1", retryAt: 99, type: "lost" })
      .does({ entity: "e", patch: { title: "mine" }, type: "edit" });
    return paused;
  },
  refused: () => world().edit({ title: "mine" }).does({ key: "k1", reason: "too-long", type: "refused" }),
  sending: () => world().edit({ title: "mine" }),
  unanswered: () => world().edit({ title: "mine" }).does({ key: "k1", type: "lost" }).does({ key: "k1", type: "lost" }),
};

const about: Record<"accepted" | "conflicted" | "dismiss" | "insist" | "lost" | "refused" | "retry", (id: string, key: string) => Event> = {
  accepted: (_, key) => ({ key, rev: 2, type: "accepted" }),
  conflicted: (_, key) => ({ current: { fields: { ...server, title: "theirs" }, rev: 3 }, key, type: "conflicted" }),
  dismiss: id => ({ id, type: "dismiss" }),
  insist: id => ({ id, type: "insist" }),
  lost: (_, key) => ({ key, type: "lost" }),
  refused: (_, key) => ({ key, reason: "no", type: "refused" }),
  retry: id => ({ id, type: "retry" }),
};

/** The whole table. A pair that is not here must be refused. */
const listed: Record<string, OpState | "left"> = {
  "conflict dismiss": "left",
  "conflict insist": "sending",
  "gone dismiss": "left",
  "refused dismiss": "left",
  "refused retry": "left",
  "sending accepted": "accepted",
  "sending conflicted": "conflict",
  "sending lost": "sending",
  "sending refused": "refused",
};

test("every pair of state and event that is not listed is refused and changes nothing", () => {
  const seen = new Set<string>();
  for (const [name, build] of Object.entries(reach)) {
    for (const [type, event] of Object.entries(about)) {
      const { ports, state } = build();
      const op = state.ops.find(item => item.entity === "e")!;
      assert.equal(op.state, name);
      const pair = `${name} ${type}`;
      const step = reduce(state, event(op.id, op.key), ports);
      if (!(pair in listed)) {
        assert.ok(step.rejected, pair);
        assert.equal(step.state, state, pair);
        assert.deepEqual(step.effects, [], pair);
        continue;
      }
      seen.add(pair);
      assert.equal(step.rejected, null, pair);
      assert.equal(step.state.ops.find(item => item.id === op.id)?.state ?? "left", listed[pair], pair);
    }
  }
  assert.deepEqual([...seen].sort(), Object.keys(listed).sort());
});

test("events about nothing are refused", () => {
  const { ports, state } = world();
  for (const event of Object.values(about)) assert.ok(reduce(state, event("nobody", "nobody"), ports).rejected);
  assert.ok(reduce(state, { entity: "unknown", patch: { title: "x" }, type: "edit" }, ports).rejected);
  assert.ok(reduce(state, { entity: "unknown", type: "remove" }, ports).rejected);
  const deleted = world().remove();
  assert.ok(reduce(deleted.state, { entity: "e", patch: { title: "x" }, type: "edit" }, ports).rejected);
  assert.ok(reduce(deleted.state, { entity: "e", type: "remove" }, ports).rejected);
});

test("a change is seen and sent at once, with the revision it was made on", () => {
  const it = world().edit({ title: "mine" });
  assert.deepEqual(it.sees(), { ...server, title: "mine" });
  assert.deepEqual(it.sent, [{ baseRev: 1, entity: "e", key: "k1", patch: { title: "mine" } }]);
});

test("setting the value that is already there sends nothing", () => {
  const it = world().edit({ title: "old" });
  assert.deepEqual([it.sent, it.ops()], [[], []]);
});

test("a saved change stays until a document of its revision takes its place", () => {
  const it = world().edit({ title: "mine" }).does({ key: "k1", rev: 3, type: "accepted" });
  assert.deepEqual(unsaved(it.state), []);
  // An older document that arrives late does not bring the old value back.
  assert.equal(it.observed(2, { ...server, color: "blue" }).sees()!.title, "mine");
  assert.equal(it.sees({ fields: server, rev: 2 })!.title, "mine");
  // The hand-over: the caller's newer document replaces the change in one call.
  assert.equal(it.sees({ fields: { ...server, title: "server's mine" }, rev: 3 })!.title, "server's mine");
  assert.deepEqual(it.observed(3, { ...server, title: "mine" }).ops(), []);
  assert.equal(it.sees({ fields: server, rev: 2 })!.title, "mine");
});

test("a document that comes before the answer, twice, or late changes nothing for the person", () => {
  const saved = { ...server, title: "mine" };
  const it = world().edit({ title: "mine" }).observed(2, saved).observed(2, saved).observed(1, server);
  assert.deepEqual(it.sees(), saved);
  assert.deepEqual(it.does({ key: "k1", rev: 2, type: "accepted" }).ops(), []);
  assert.deepEqual(it.sees(), saved);
});

test("a lost answer is asked for once more with the same key, then waits", () => {
  const it = world().edit({ title: "mine" }).does({ key: "k1", type: "lost" });
  assert.equal(it.sent.length, 2);
  it.does({ key: "k1", type: "lost" });
  assert.equal(it.sent.length, 2);
  assert.equal(it.sees()!.title, "mine");
  assert.equal(unsaved(it.state).length, 1);
  it.does({ type: "resume" });
  assert.equal(it.sent.length, 3);
  for (const request of it.sent) assert.deepEqual(request, it.sent[0]);
});

test("a change whose answer was lost is never altered, and one request is open at a time", () => {
  const it = world().edit({ title: "a" }).does({ key: "k1", retryAt: 9, type: "lost" }).edit({ title: "b" });
  assert.deepEqual(it.does({ type: "resume" }).sent.map(({ key, patch }) => [key, patch]), [["k1", { title: "a" }], ["k1", { title: "a" }]]);
  it.does({ key: "k1", type: "lost" });
  assert.deepEqual([it.sent.length, it.sees()!.title], [2, "b"]);
});

test("a server that asks for time stops every change, not only one", () => {
  const it = world().edit({ title: "mine" }).does({ key: "k1", retryAt: 50, type: "lost" });
  it.does({ document: { fields: server, rev: 1 }, entity: "f", type: "observed" }).does({ entity: "f", patch: { title: "two" }, type: "edit" });
  assert.deepEqual([it.sent.length, it.wakes], [1, [50]]);
  it.does({ type: "resume" });
  assert.deepEqual(it.sent.map(request => request.key), ["k1", "k1", "k2"]);
});

/** One change that got no answer twice, so it rests for 2 s. */
const resting = () => reach.unanswered();
const signal = { type: "signal" } as const;
const wake = { type: "wake" } as const;
const lostAgain = { key: "k1", type: "lost" } as const;

test("signs before the pause is over send nothing, and the change goes out at its end", () => {
  const it = resting();
  for (let turn = 0; turn < 20; turn++) it.does(signal);
  assert.equal(it.sent.length, 2);
  const { notBefore } = it.state.ops[0]!;
  assert.deepEqual(new Set(it.wakes), new Set([notBefore]));
  it.later(2_000).does(wake);
  assert.equal(it.sent.length, 3);
  assert.equal(it.sent[2]!.key, "k1");
});

test("a timer without a sign sends nothing", () => {
  const it = resting().later(600_000).does(wake);
  assert.equal(it.sent.length, 2);
  assert.equal(it.does(signal).sent.length, 3);
});

test("the pause doubles with every lost answer, whatever is read between, and ends at 2.5 min without the random part", () => {
  const it = resting();
  const pauses: number[] = [];
  for (let turn = 0; turn < 9; turn++) {
    const { notBefore } = it.state.ops[0]!;
    pauses.push(Math.round((notBefore - it.ports.now()) / 1_000));
    it.observed(1, server).later(300_000).does(signal).does(lostAgain);
  }
  assert.deepEqual(pauses, [2, 4, 8, 16, 32, 64, 128, 150, 150]);
});

test("asking by hand sends at once and starts the pauses anew", () => {
  const it = resting().later(9_000).does(signal).does(lostAgain).does({ type: "resume" });
  assert.equal(it.sent.length, 4);
  it.does(lostAgain).later(2_000).does(signal);
  assert.equal(it.sent.length, 5);
});

test("a saved change ends the pause of the others", () => {
  const other = { document: { fields: server, rev: 1 }, entity: "other", type: "observed" } as const;
  const save = (it: ReturnType<typeof world>) => it.does(other).does({ entity: "other", patch: { title: "x" }, type: "edit" }).does({ key: "k2", rev: 2, type: "accepted" });
  const signalled = save(resting().does(signal));
  assert.equal(signalled.sent.at(-1)!.key, "k1");
  const quiet = save(resting());
  assert.equal(quiet.sent.length, 3);
  quiet.does(signal).does(lostAgain).later(2_000).does(signal);
  assert.equal(quiet.sent.length, 5);
});

test("the time named for one change does not cut short the longer time named for another", () => {
  const it = resting().does({ type: "resume" }).does({ key: "k1", retryAt: 60_000, type: "lost" });
  it.does({ document: { fields: server, rev: 1 }, entity: "other", type: "observed" }).does({ entity: "other", patch: { title: "x" }, type: "edit" });
  // The time of the other change is over.
  it.later(10_000).does(wake);
  assert.deepEqual(it.sent.map(({ key }) => key), ["k1", "k1", "k1", "k2"]);
  assert.equal(it.wakes.at(-1), 60_000);
  assert.equal(it.later(50_000).does(wake).sent.at(-1)!.key, "k1");
});

const back = { type: "reconnected" } as const;
/** Fifth failure in a row: the pause is half a minute. */
function longResting() {
  const it = resting();
  for (let turn = 0; turn < 4; turn++) it.later(300_000).does(signal).does(lostAgain);
  return it;
}

test("a network that was lost and is back ends a long pause after a short random rest", () => {
  const it = longResting();
  it.ports.random = () => 0.5;
  it.does(back);
  assert.equal(it.sent.length, 6);
  const rest = it.wakes.at(-1)! - it.ports.now();
  assert.ok(rest > 900 && rest <= 1_000, `${rest}`);
  it.later(1_000).does(wake);
  assert.equal(it.sent.length, 7);
  it.ports.random = () => 0;
  it.does(lostAgain).later(2_000).does(signal);
  assert.equal(it.sent.length, 8);
});

test("a network that comes and goes starts the pauses anew once in 30 s", () => {
  const it = longResting().does(back).does(lostAgain);
  assert.equal(it.sent.length, 7);
  it.does(back).does(back);
  assert.equal(it.sent.length, 7);
  it.later(2_000).does(wake).does(lostAgain).does(back);
  assert.equal(it.sent.length, 8);
  it.later(28_000).does(wake).does(lostAgain).does(back);
  assert.equal(it.sent.length, 10);
});

test("the 30 s until a network that came back starts the pauses anew again keep their length when the clock is set back", () => {
  const it = longResting().does(back).does(lostAgain);
  const cameBack = it.state.reconnectedAt!;
  it.later(-10_000).does({ by: 10_000, type: "clock-set-back" });
  assert.equal(it.state.reconnectedAt, cameBack - 10_000);
  assert.equal(it.later(29_000).does(back).state.reconnectedAt, cameBack - 10_000);
  assert.ok(it.later(1_000).does(lostAgain).does(back).state.reconnectedAt! >= cameBack + 20_000);
});

test("a try whose answer is lost after the network came back rests only shortly", () => {
  const it = longResting().later(300_000).does(signal).does(back).does(lostAgain);
  assert.equal(it.sent.length, 7);
  it.later(2_000).does(signal);
  assert.equal(it.sent.length, 8);
});

test("only the person asks before the time the server named, also when the pause of another change ended", () => {
  const other = { document: { fields: server, rev: 1 }, entity: "other", type: "observed" } as const;
  const named = () => resting().does({ type: "resume" }).does({ key: "k1", retryAt: 60_000, type: "lost" });
  for (const sign of [back, { type: "confirmed" }, signal] as const) {
    // While everything is paused, and after a wake that came for another change.
    assert.equal(named().does(sign).later(59_000).does(sign).sent.length, 3, sign.type);
    const it = named().later(10_000).does(wake).does(sign);
    assert.equal(it.sent.length, 3, sign.type);
    assert.equal(it.wakes.at(-1), 60_000, sign.type);
    assert.equal(it.later(50_000).does(wake).sent.length, 4, sign.type);
  }
  const saved = named().later(10_000).does(wake).does(other).does({ entity: "other", patch: { title: "x" }, type: "edit" }).does({ key: "k2", rev: 2, type: "accepted" });
  assert.equal(saved.sent.length, 4);
  assert.equal(saved.wakes.at(-1), 60_000);
  assert.equal(named().does({ type: "resume" }).sent.length, 4);
});

test("no sign during a pause that the server wants shortens the rest of another change, and the next one does", () => {
  for (const sign of [back, { type: "confirmed" }] as const) {
    const it = longResting().does({ document: { fields: server, rev: 1 }, entity: "other", type: "observed" })
      .does({ entity: "other", patch: { title: "x" }, type: "edit" });
    it.does({ key: "k2", retryAt: it.ports.now() + 10_000, type: "lost" }).does(sign);
    assert.equal(it.sent.length, 7, sign.type);
    it.later(10_000).does(wake);
    assert.deepEqual(it.sent.slice(6).map(({ key }) => key), ["k2", "k2"], sign.type);
    assert.equal(it.does(sign).sent.at(-1)!.key, "k1", sign.type);
  }
});

test("a stored change under a clock that was set back rests no longer than its pause, and keeps to the time the server named", () => {
  const hour = 3_600_000;
  const own = longResting().later(2 * hour).does(signal).does(lostAgain).later(-hour).does(signal);
  assert.equal(own.sent.length, 7);
  assert.ok(own.wakes.at(-1)! - own.ports.now() <= 64_000);
  assert.equal(own.later(64_000).does(signal).sent.length, 8);

  const reconnected = longResting().later(10_000);
  reconnected.ports.random = () => 0.5;
  reconnected.does(back).later(-5_000).does(signal);
  assert.equal(reconnected.sent.length, 6);
  assert.equal(reconnected.later(1_000).does(wake).sent.length, 7);

  const named = world().later(2 * hour).edit({ title: "mine" });
  named.does({ key: "k1", retryAt: named.ports.now() + 60_000, type: "lost" }).does(wake).later(-hour).does(signal);
  assert.equal(named.later(59_000).does(signal).sent.length, 1);
  assert.equal(named.later(1_000).does(signal).sent.length, 2);
});

test("a clock that starts from zero leaves no time below zero", () => {
  const { state } = world().later(5_000).edit({ title: "mine" }).does({ by: 9_000_000, type: "clock-set-back" });
  assert.equal(state.ops[0]!.since, 0);
});

test("a clock that was set back leaves a time that was never set alone", () => {
  const it = world().later(5_000).edit({ title: "mine" }).does({ by: 1_000, type: "clock-set-back" });
  const { notBefore, restsFrom, retryAt } = it.state.ops[0]!;
  assert.deepEqual([notBefore, restsFrom, retryAt], [0, 0, 0]);
});

test("a confirmed session ends a long pause at once", () => {
  assert.equal(longResting().does({ type: "confirmed" }).sent.length, 7);
});

test("the first repeat waits for the time the server named, and a longer pause is not cut short by it", () => {
  const first = world().edit({ title: "mine" }).does({ key: "k1", retryAt: 1_000, type: "lost" }).does(signal);
  assert.equal(first.sent.length, 1);
  assert.equal(first.later(1_000).does(wake).sent.length, 2);
  const it = resting().does({ type: "resume" }).does({ key: "k1", retryAt: 10, type: "lost" }).later(10).does(wake);
  assert.equal(it.sent.length, 3);
  assert.equal(it.wakes.at(-1), it.state.ops[0]!.notBefore);
  assert.equal(it.later(4_000).does(wake).sent.length, 4);
});

test("edits made while one is on its way join into one that follows it", () => {
  const it = world().edit({ title: "a" }).edit({ title: "b" }).edit({ color: "blue" });
  assert.equal(it.sent.length, 1);
  it.does({ key: "k1", rev: 2, type: "accepted" });
  assert.deepEqual(it.sent[1], { baseRev: 2, entity: "e", key: "k2", patch: { color: "blue", title: "b" } });
});

test("an unsent edit that is put back is no longer a change", () => {
  const it = world().edit({ title: "a" }).edit({ color: "blue" }).edit({ color: "red" });
  assert.equal(it.does({ key: "k1", rev: 2, type: "accepted" }).sent.length, 1);
});

test("someone else's change of another field is kept and mine is sent again", () => {
  const it = world().edit({ title: "mine" }).does({ current: { fields: { ...server, color: "blue" }, rev: 5 }, key: "k1", type: "conflicted" });
  assert.deepEqual(it.sees(), { ...server, color: "blue", title: "mine" });
  assert.deepEqual(it.sent[1], { baseRev: 5, entity: "e", key: "k2", patch: { title: "mine" } });
});

test("the same field changed on both sides is shown as theirs and asked about", () => {
  const it = reach.conflict();
  assert.equal(it.sees()!.title, "theirs");
  assert.deepEqual(it.ops(), [["conflict", { title: "mine" }]]);
  it.does({ id: "k1", type: "insist" });
  assert.equal(it.sees()!.title, "mine");
  assert.deepEqual(it.sent[1], { baseRev: 2, entity: "e", key: "k2", patch: { title: "mine" } });
});

test("after three rebases the person is asked", () => {
  const it = world().edit({ title: "mine" });
  for (let turn = 1; turn <= 4; turn++) {
    it.does({ current: { fields: { ...server, color: `c${turn}` }, rev: turn + 1 }, key: `k${turn}`, type: "conflicted" });
  }
  assert.deepEqual([it.sent.length, it.ops()], [4, [["conflict", { title: "mine" }]]]);
});

test("a conflict that already holds my value means it was saved", () => {
  const it = world().edit({ title: "mine" }).does({ current: { fields: { ...server, title: "mine" }, rev: 2 }, key: "k1", type: "conflicted" });
  assert.deepEqual([it.ops(), it.sees()!.title], [[], "mine"]);
  const deleted = world().remove().does({ current: { fields: null, rev: 2 }, key: "k1", type: "conflicted" });
  assert.deepEqual([deleted.ops(), deleted.sees()], [[], null]);
});

test("refusing the first of three changes keeps the others", () => {
  const it = world().edit({ title: "a" }).edit({ color: "blue" }).edit({ title: "b" });
  it.does({ key: "k1", reason: "too-long", type: "refused" });
  // The later title was typed over the refused one, so they are one draft.
  assert.deepEqual(it.ops(), [["refused", { title: "b" }], ["sending", { color: "blue" }]]);
  assert.deepEqual(it.sees(), { ...server, color: "blue" });
  assert.equal(it.state.ops[0]!.reason, "too-long");
  assert.deepEqual(it.sent[1], { baseRev: 1, entity: "e", key: "k2", patch: { color: "blue" } });
});

test("a later edit joins a draft without touching the draft's other fields", () => {
  const it = world().edit({ color: "blue", title: "a" }).edit({ title: "b" }).does({ key: "k1", reason: "no", type: "refused" });
  assert.deepEqual(it.ops(), [["refused", { color: "blue", title: "b" }]]);
});

test("typing a field again replaces its draft and leaves the draft's other fields", () => {
  const it = world().edit({ color: "blue", title: "a" }).does({ key: "k1", reason: "no", type: "refused" }).edit({ title: "b" });
  assert.deepEqual(it.ops(), [["refused", { color: "blue" }], ["sending", { title: "b" }]]);
});

test("a queued change notices what changed under it before it is sent", () => {
  const it = world().edit({ title: "mine" }).edit({ color: "blue" });
  it.does({ current: { fields: { ...server, color: "green" }, rev: 4 }, key: "k1", type: "conflicted" });
  it.does({ key: "k3", rev: 5, type: "accepted" });
  assert.deepEqual(it.ops(), [["accepted", { title: "mine" }], ["conflict", { color: "blue" }]]);
  assert.deepEqual(it.sees(), { ...server, color: "green", title: "mine" });
});

test("deleting hides at once and comes back when it is refused", () => {
  const it = world().remove();
  assert.equal(it.sees(), null);
  assert.deepEqual(it.sent, [{ baseRev: 1, entity: "e", key: "k1", patch: null }]);
  it.does({ key: "k1", reason: "forbidden", type: "refused" });
  assert.deepEqual(it.sees(), server);
});

test("deleting something that someone just changed asks first", () => {
  const it = world().remove().does({ current: { fields: { ...server, title: "theirs" }, rev: 2 }, key: "k1", type: "conflicted" });
  assert.deepEqual([it.ops(), it.sees()!.title], [[["conflict", null]], "theirs"]);
  assert.equal(it.does({ id: "k1", type: "insist" }).sees(), null);
  // A new revision with the same content is not a change to ask about.
  const touched = world().remove().does({ current: { fields: server, rev: 2 }, key: "k1", type: "conflicted" });
  assert.deepEqual([touched.sent.length, touched.sees()], [2, null]);
});

test("deleting asks first when an unsent edit covered someone else's newer value", () => {
  const it = world().edit({ title: "a" }).edit({ color: "blue" }).observed(2, { ...server, color: "green", title: "a" }).remove();
  assert.deepEqual(it.does({ key: "k1", rev: 2, type: "accepted" }).ops(), [["conflict", null], ["conflict", { color: "blue" }]]);
  assert.equal(it.sees()!.color, "green");
});

test("deleting replaces unsent edits, and a refused edit before it is not asked about", () => {
  const it = world().edit({ title: "a" }).edit({ color: "blue" }).remove();
  assert.deepEqual(it.ops(), [["sending", { title: "a" }], ["queued", null]]);
  it.does({ key: "k1", reason: "no", type: "refused" });
  assert.deepEqual(it.ops(), [["sending", null]]);
  assert.equal(it.does({ key: "k3", rev: 2, type: "accepted" }).sees(), null);
  assert.deepEqual(it.observed(2, null).ops(), []);
  assert.equal(it.sees({ fields: server, rev: 1 }), null);
});

test("a refused delete gives back the unsent edits it replaced, and they are sent", () => {
  const it = world().edit({ title: "a" }).edit({ color: "blue" }).remove().does({ key: "k1", rev: 2, type: "accepted" });
  it.does({ key: "k3", reason: "forbidden", type: "refused" });
  assert.deepEqual(it.sees(), { ...server, color: "blue", title: "a" });
  assert.deepEqual(it.sent.at(-1), { baseRev: 2, entity: "e", key: "k2", patch: { color: "blue" } });
  assert.deepEqual(it.ops().filter(([at]) => at !== "accepted"), [["refused", null], ["sending", { color: "blue" }]]);
});

test("a delete that meets someone else's change gives the edits back too", () => {
  const it = world().edit({ title: "a" }).edit({ color: "blue" }).remove().does({ key: "k1", rev: 2, type: "accepted" });
  it.does({ current: { fields: { ...server, place: "Praha", title: "a" }, rev: 3 }, key: "k3", type: "conflicted" });
  assert.deepEqual(it.sees(), { color: "blue", place: "Praha", title: "a" });
  assert.deepEqual(it.sent.at(-1), { baseRev: 3, entity: "e", key: "k2", patch: { color: "blue" } });
  // "Delete anyway" while the edit is on its way deletes after it, unasked.
  it.does({ id: "k3", type: "insist" }).does({ key: "k2", rev: 4, type: "accepted" });
  assert.equal(it.sees(), null);
  assert.deepEqual([it.sent.at(-1)!.baseRev, it.sent.at(-1)!.patch], [4, null]);
});

test("a refused edit that a delete replaced comes back as a draft with what was typed over it", () => {
  const it = world().edit({ title: "a" }).edit({ color: "blue", title: "b" }).remove();
  it.does({ key: "k1", reason: "too-long", type: "refused" }).does({ key: "k3", reason: "forbidden", type: "refused" });
  assert.deepEqual(it.ops(), [["refused", null], ["refused", { title: "b" }], ["sending", { color: "blue" }]]);
  assert.equal(it.state.ops[1]!.reason, "too-long");
  assert.deepEqual(it.sees(), { ...server, color: "blue" });
});

test("a draft is replaced by a delete, and comes back when that is refused", () => {
  const it = reach.refused().remove();
  assert.deepEqual(it.ops(), [["sending", null]]);
  it.does({ key: "k2", reason: "forbidden", type: "refused" });
  assert.deepEqual(it.ops(), [["refused", null], ["refused", { title: "mine" }]]);
});

test("a refused change is tried again as a new one", () => {
  const it = reach.refused().does({ id: "k1", type: "retry" });
  assert.deepEqual(it.ops(), [["sending", { title: "mine" }]]);
  assert.deepEqual(it.sent[1], { baseRev: 1, entity: "e", key: "k2", patch: { title: "mine" } });
  const removal = world().remove().does({ key: "k1", reason: "no", type: "refused" }).does({ id: "k1", type: "retry" });
  assert.deepEqual([removal.sees(), removal.sent[1]!.key], [null, "k2"]);
});

test("trying again after someone deleted the entity keeps an edit, and has nothing left to delete", () => {
  const it = reach.refused().observed(2, null).does({ id: "k1", type: "retry" });
  assert.deepEqual([it.ops(), it.sent.length], [[["gone", { title: "mine" }]], 1]);
  const removal = world().remove().does({ key: "k1", reason: "no", type: "refused" }).observed(2, null);
  assert.deepEqual(removal.does({ id: "k1", type: "retry" }).ops(), []);
});

test("a queued change to the value that someone else has just set is not a conflict", () => {
  const it = world().edit({ title: "mine" }).edit({ color: "blue" });
  it.does({ current: { fields: { ...server, color: "blue" }, rev: 4 }, key: "k1", type: "conflicted" });
  it.does({ key: "k3", rev: 5, type: "accepted" });
  assert.deepEqual(it.sent.at(-1), { baseRev: 5, entity: "e", key: "k2", patch: { color: "blue" } });
});

test("a document of the same revision replaces the one before it", () => {
  assert.equal(world().observed(1, { ...server, title: "normalized" }).sees()!.title, "normalized");
});

test("a copy of the revision that was deleted does not bring it back", () => {
  const it = world().observed(1, null).observed(1, server);
  assert.deepEqual([it.sees(), view(it.state, "e", { fields: server, rev: 1 })!.fields], [null, null]);
  assert.equal(it.observed(2, server).sees()!.title, server.title);
});

test("a document is forgotten only when no change stands on it", () => {
  const it = world().edit({ title: "mine" });
  assert.ok(reduce(it.state, { entity: "e", type: "forget" }, it.ports).rejected);
  it.does({ key: "k1", rev: 2, type: "accepted" }).observed(2, { ...server, title: "mine" }).does({ entity: "e", type: "forget" });
  assert.deepEqual(it.state.documents, {});
});

test("editing something that was deleted keeps the draft", () => {
  const it = reach.gone();
  assert.deepEqual([it.ops(), it.sees()], [[["gone", { title: "mine" }]], null]);
});

/** A new entity on its way to the server as `k1`. */
function making(fields: Fields = { place: null, title: "new" }) {
  const made = world();
  made.sent.length = 0;
  const self = {
    ...made,
    edit: (patch: Fields) => (made.does({ entity: "n", patch, type: "edit" }), self),
    get all() { return made.state; },
    get drafts() { return made.state.ops.map(({ patch, state }) => [state, patch]); },
    does: (event: Event) => (made.does(event), self),
    remove: () => (made.does({ entity: "n", type: "remove" }), self),
    get sees() { return view(made.state, "n")?.fields; },
  };
  return self.does({ entity: "n", fields, type: "create" });
}
const pausedMaking = () => making().does({ key: "k1", retryAt: 9, type: "lost" });
const noAnswer = { key: "k1", type: "lost" } as const;

test("something new is shown at once and sent whole on revision 0", () => {
  const made = making();
  assert.deepEqual(made.sees, { place: null, title: "new" });
  assert.deepEqual(made.sent, [{ baseRev: 0, entity: "n", key: "k1", patch: { place: null, title: "new" } }]);
  assert.equal(unsaved(made.all).length, 1);
});

test("an entity is made once", () => {
  const made = making();
  assert.equal(reduce(made.all, { entity: "n", fields: {}, type: "create" }, made.ports).rejected, "create: it exists already");
});

test("an edit of something new goes on top of what was saved", () => {
  const made = making().edit({ title: "newer" });
  assert.equal(made.sent.length, 1);
  made.does({ key: "k1", rev: 1, type: "accepted" });
  assert.deepEqual(made.sees, { place: null, title: "newer" });
  assert.deepEqual(made.sent[1], { baseRev: 1, entity: "n", key: "k2", patch: { title: "newer" } });
});

test("edits before the first attempt are sent with it", () => {
  const made = world().edit({ title: "x" }).does({ key: "k1", retryAt: 9, type: "lost" });
  made.does({ entity: "n", fields: { place: null, title: "new" }, type: "create" })
    .does({ entity: "n", patch: { place: "Brno", title: "newer" }, type: "edit" })
    .does({ entity: "n", patch: { place: null }, type: "edit" })
    .does({ type: "resume" });
  assert.deepEqual(made.sent.at(-1), { baseRev: 0, entity: "n", key: "k2", patch: { place: null, title: "newer" } });
});

test("something new that was never sent is deleted without a word to the server", () => {
  const made = world().edit({ title: "x" }).does({ key: "k1", retryAt: 9, type: "lost" });
  made.does({ entity: "n", fields: { title: "new" }, type: "create" }).does({ entity: "n", type: "remove" });
  assert.equal(view(made.state, "n")?.fields, null);
  assert.deepEqual(made.state.ops.map(op => op.entity), ["e"]);
});

test("something new that may have been saved is deleted once that is known", () => {
  const made = pausedMaking().remove();
  assert.equal(made.sees, null);
  made.does({ type: "resume" }).does({ key: "k1", rev: 1, type: "accepted" });
  assert.deepEqual(made.sent.at(-1), { baseRev: 1, entity: "n", key: "k2", patch: null });
});

test("a delete of something new that is refused leaves nothing", () => {
  const made = making().remove().does({ key: "k1", reason: "no", type: "refused" });
  assert.deepEqual([made.sees, made.drafts, made.sent.length], [null, [], 1]);
});

test("a repeat has the same key and the same content", () => {
  const made = making().edit({ title: "newer" }).does(noAnswer);
  assert.deepEqual(made.sent[1], made.sent[0]);
});

test("a refused one is kept whole, with the edits made since, and can be tried again", () => {
  const made = making().edit({ colour: "red", title: "newer" }).does({ key: "k1", reason: "no", type: "refused" });
  assert.equal(made.sees, null);
  assert.deepEqual(made.drafts, [["refused", { colour: "red", place: null, title: "newer" }]]);
  made.does({ id: "k1", type: "retry" });
  assert.deepEqual(made.sees, { colour: "red", place: null, title: "newer" });
  assert.deepEqual(made.sent[1], { baseRev: 0, entity: "n", key: "k3", patch: { colour: "red", place: null, title: "newer" } });
});

test("a refused one that turns out to exist is edited by trying again", () => {
  const made = making().does({ key: "k1", reason: "no", type: "refused" })
    .does({ document: { fields: { place: "Brno", title: "new" }, rev: 1 }, entity: "n", type: "observed" })
    .does({ id: "k1", type: "retry" });
  assert.deepEqual(made.sent[1], { baseRev: 1, entity: "n", key: "k2", patch: { place: null } });
});

test("a conflict on revision 0 does not say that something new was saved", () => {
  const made = making().does({ current: { fields: null, rev: 0 }, key: "k1", type: "conflicted" });
  assert.deepEqual([made.sees, made.drafts], [null, [["gone", { place: null, title: "new" }]]]);
});

test("a server that knows the ID has saved it, whatever became of it since", () => {
  const made = making().does({ current: { fields: { place: "Brno", title: "new" }, rev: 2 }, key: "k1", type: "conflicted" });
  assert.deepEqual([made.sees, made.drafts], [{ place: "Brno", title: "new" }, []]);
  const deleted = making().does({ current: { fields: null, rev: 2 }, key: "k1", type: "conflicted" });
  assert.deepEqual([deleted.sees, deleted.drafts], [null, []]);
});

test("a wait of one calendar account holds only its change, which goes out once when the wait is over", () => {
  const it = world().does({ document: { fields: server, rev: 1 }, entity: "other", type: "observed" }).edit({ title: "mine" });
  const until = it.ports.now() + 60_000;
  it.does({ key: "k1", type: "lost", waitsUntil: until });
  assert.equal(it.state.paused, false);
  assert.deepEqual(it.wakes, [until]);
  it.does({ entity: "other", patch: { title: "x" }, type: "edit" });
  assert.deepEqual(it.sent.map(({ key }) => key), ["k1", "k2"]);
  it.does({ key: "k2", rev: 2, type: "accepted" }).does({ type: "signal" }).later(30_000).does({ type: "signal" });
  assert.deepEqual(it.sent.map(({ key }) => key), ["k1", "k2"]);
  assert.equal(it.wakes.at(-1), until);
  it.later(60_000).does({ type: "wake" });
  assert.deepEqual(it.sent.map(({ key }) => key), ["k1", "k2", "k1"]);
  // The server's own Retry-After still holds every change.
  const all = world().does({ document: { fields: server, rev: 1 }, entity: "other", type: "observed" }).edit({ title: "mine" });
  all.does({ key: "k1", retryAt: all.ports.now() + 60_000, type: "lost" }).does({ entity: "other", patch: { title: "x" }, type: "edit" });
  assert.deepEqual(all.sent.map(({ key }) => key), ["k1"]);
});

/** Changes to several entities, with at most so many requests out. */
function crowd(entities: readonly string[], atOnce?: number) {
  let keys = 0;
  let state: State = emptyState;
  const sent: string[] = [];
  const does = (event: Event) => {
    const step = reduce(state, event, { ...(atOnce !== undefined && { atOnce }), key: () => `k${++keys}`, madeBy: "1", now: () => 1, random: () => 0 });
    assert.equal(step.rejected, null);
    state = step.state;
    for (const effect of step.effects) if (effect.type === "send") sent.push(`${effect.request.entity}:${effect.request.key}`);
  };
  for (const entity of new Set(entities)) does({ document: { fields: { title: "old" }, rev: 1 }, entity, type: "observed" });
  for (const [index, entity] of entities.entries()) does({ entity, patch: { [`field${index}`]: "mine" }, type: "edit" });
  return { does, sent };
}

test("without a limit every entity is sent at once", () => {
  assert.equal(crowd(["a", "b", "c", "d", "e", "f"]).sent.length, 6);
});

test("over the limit the next change goes when one has its answer, whatever that is", () => {
  const it = crowd(["a", "b", "c", "d", "e"], 2);
  assert.deepEqual(it.sent, ["a:k1", "b:k2"]);
  it.does({ key: "k2", rev: 2, type: "accepted" });
  assert.deepEqual(it.sent.slice(2), ["c:k3"]);
  it.does({ key: "k1", reason: "no", type: "refused" });
  assert.deepEqual(it.sent.slice(3), ["d:k4"]);
  it.does({ key: "k3", type: "lost" });
  // The repeat of the lost one is the oldest, so it goes first.
  assert.deepEqual(it.sent.slice(4), ["c:k3"]);
  it.does({ key: "k3", type: "lost" });
  assert.deepEqual(it.sent.slice(5), ["e:k5"]);
});

test("changes of one entity keep their order under a limit, and never go out together", () => {
  const it = crowd(["a", "a", "b", "c"], 2);
  assert.deepEqual(it.sent, ["a:k1", "b:k3"]);
  it.does({ key: "k1", rev: 2, type: "accepted" });
  assert.deepEqual(it.sent.slice(2), ["a:k2"]);
});

/** Each change with what goes along with it. */
const alongs = (it: ReturnType<typeof world>) => it.state.ops.map(({ along, patch, state: at }) => [at, patch, along]);
const refused = (key: string): Event => ({ key, reason: "no", type: "refused" });

test("what only goes along makes a change of its own, and is not asked about when someone else changed the entity", () => {
  const it = world().edit({}, "a");
  assert.deepEqual(alongs(it), [["sending", {}, "a"]]);
  assert.deepEqual(it.sent, [{ baseRev: 1, entity: "e", key: "k1", patch: {} }]);
  it.observed(2, { ...server, title: "theirs" });
  assert.deepEqual([it.sees()!.title, alongs(it)], ["theirs", [["sending", {}, "a"]]]);
  it.does({ key: "k1", rev: 1, type: "accepted" });
  assert.deepEqual([it.state.ops, unsaved(it.state)], [[], []]);
});

test("nothing new and nothing along is no change, and an entity that is gone takes nothing along", () => {
  const it = world().edit({});
  assert.deepEqual(it.state.ops, []);
  it.observed(2, null);
  assert.equal(reduce(it.state, { along: "a", entity: "e", patch: {}, type: "edit" }, it.ports).rejected, "edit: nothing to edit");
});

test("an unsent change takes the newest along, and one that was sent stays as it was", () => {
  const it = world().edit({ title: "mine" }, "a").edit({}, "b").edit({}, null);
  assert.deepEqual(alongs(it), [["sending", { title: "mine" }, "a"], ["queued", {}, null]]);
  it.edit({ color: "blue" });
  assert.deepEqual(alongs(it)[1], ["queued", { color: "blue" }, null]);
  // The colour is put back; what goes along is still new.
  it.edit({ color: "red" });
  assert.deepEqual(alongs(it)[1], ["queued", {}, null]);
});

test("what goes along with a refused change does not go on with a later one", () => {
  const it = world().edit({ color: "blue", title: "a" }, "a").edit({ place: "Praha", title: "b" }).does(refused("k1"));
  assert.deepEqual(alongs(it), [["refused", { color: "blue", title: "b" }, "a"], ["sending", { place: "Praha" }, undefined]]);
});

test("a later change that goes on takes its own along, and the draft before it loses the older one", () => {
  const it = world().edit({ title: "a" }, "a").edit({ title: "b" }, "b").does(refused("k1"));
  assert.deepEqual(alongs(it), [["refused", { title: "b" }, undefined], ["sending", {}, "b"]]);
  const only = world().edit({}, "a").edit({}, "b").does(refused("k1"));
  assert.deepEqual(alongs(only), [["sending", {}, "b"]]);
});

test("something new that is refused keeps the newest along", () => {
  const it = world().does({ along: "a", entity: "n", fields: { title: "new" }, type: "create" })
    .does({ along: "b", entity: "n", patch: {}, type: "edit" }).does(refused("k1"));
  assert.deepEqual(alongs(it), [["refused", { title: "new" }, "b"]]);
});

test("choosing anew replaces what goes along with a draft, and leaves its fields", () => {
  const it = world().edit({ title: "mine" }, "a").does(refused("k1")).edit({}, "b");
  assert.deepEqual(alongs(it), [["refused", { title: "mine" }, undefined], ["sending", {}, "b"]]);
  const only = world().edit({}, "a").does(refused("k1")).edit({}, "b");
  assert.deepEqual(alongs(only), [["sending", {}, "b"]]);
});

test("a change keeps what goes along when it is made again, tried again or insisted on", () => {
  const theirs = (title: string, color = "red"): Event => ({ current: { fields: { ...server, color, title }, rev: 2 }, key: "k1", type: "conflicted" });
  assert.deepEqual(alongs(world().edit({ title: "mine" }, "a").does(theirs("old", "blue"))), [["sending", { title: "mine" }, "a"]]);
  assert.deepEqual(alongs(world().edit({ title: "mine" }, "a").does(refused("k1")).does({ id: "k1", type: "retry" })), [["sending", { title: "mine" }, "a"]]);
  assert.deepEqual(alongs(world().edit({ title: "mine" }, "a").does(theirs("theirs")).does({ id: "k1", type: "insist" })), [["sending", { title: "mine" }, "a"]]);
});

test("a delete that is refused gives back what went along with the unsent edits", () => {
  const it = world().edit({ title: "a" }).edit({}, "b").remove();
  assert.deepEqual(it.state.ops.map(op => op.patch), [{ title: "a" }, null]);
  it.does({ key: "k1", rev: 2, type: "accepted" }).does(refused(it.state.ops.at(-1)!.key));
  assert.deepEqual(alongs(it).filter(([at]) => at !== "accepted" && at !== "refused"), [["sending", {}, "b"]]);
});

test("a change keeps the version that made it, whatever is asked again", () => {
  const it = world().edit({ title: "mine" }).updated();
  it.does({ current: { fields: { ...server, color: "blue" }, rev: 2 }, key: "k1", type: "conflicted" });
  assert.deepEqual([it.sent.at(-1)!.key, it.state.ops[0]!.madeBy], ["k2", "1"]);
  it.does({ current: { fields: { ...server, title: "theirs" }, rev: 3 }, key: "k2", type: "conflicted" }).does({ id: "k1", type: "insist" });
  assert.deepEqual([it.sent.length, it.state.ops[0]!.madeBy], [3, "1"]);
  it.does({ key: it.sent.at(-1)!.key, reason: "no", type: "refused" }).does({ id: "k1", type: "retry" });
  assert.deepEqual([it.sent.length, it.state.ops[0]!.madeBy], [4, "1"]);
});

test("a deletion that is asked for again is made by the version that asks", () => {
  const it = world().remove().does({ key: "k1", reason: "no", type: "refused" }).updated().does({ id: "k1", type: "retry" });
  assert.deepEqual(it.state.ops.map(op => [op.state, op.patch, op.madeBy]), [["sending", null, "2"]]);
});

const makers = (it: ReturnType<typeof world>) => it.state.ops.map(op => [op.madeBy, op.state, op.patch, op.along]);

test("an edit does not join an unsent one of another version", () => {
  const it = reach.queued().updated().does({ entity: "e", patch: { place: "Oslo", title: "newer" }, type: "edit" });
  assert.deepEqual(makers(it).slice(1), [["1", "queued", { title: "mine" }, undefined], ["2", "queued", { place: "Oslo", title: "newer" }, undefined]]);
});

test("a later edit of another version goes on whole when the one before it is refused", () => {
  const it = world().edit({ color: "blue", title: "mine" }, "a").updated().edit({ place: "Oslo", title: "newer" }, "b");
  it.does({ key: "k1", reason: "no", type: "refused" });
  assert.deepEqual(makers(it), [["1", "refused", { color: "blue" }, undefined], ["2", "sending", { place: "Oslo", title: "newer" }, "b"]]);
  assert.deepEqual(it.state.ops.map(op => op.was), [{ color: "red" }, { place: "Brno", title: "old" }]);
});

test("a refused edit is not asked about when a later one of another version has all of it", () => {
  const it = world().edit({ title: "mine" }).updated().edit({ title: "newer" }).does({ key: "k1", reason: "no", type: "refused" });
  assert.deepEqual(makers(it), [["2", "sending", { title: "newer" }, undefined]]);
});

test("something new that is refused keeps the edits of another version, and is theirs then", () => {
  const it = world().does({ entity: "n", fields: { place: "Brno", title: "new" }, type: "create" }).updated()
    .does({ entity: "n", patch: { title: "newer" }, type: "edit" }).does({ key: "k1", reason: "no", type: "refused" });
  assert.deepEqual(makers(it), [["2", "refused", { place: "Brno", title: "newer" }, undefined]]);
});
