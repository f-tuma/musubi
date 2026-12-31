import assert from "node:assert/strict";
import { test } from "node:test";

process.env.DATABASE_URL ??= "postgres://user:pass@localhost:5432/test";
process.env.ENVIRONMENT ??= "test";
process.env.BETTER_AUTH_URL ??= "http://localhost:7531";

// Loaded after the environment above is set.
const loaded = Promise.all([import("./member_notices"), import("./metrics")]);

const members: Record<string, string[]> = { family: ["ann", "bob"], work: ["bob", "cid"] };

/** Calendars that show events of another one. */
const linked: Record<string, string[]> = { family: ["family", "work"] };

const noConnection = { message: "no connection" };

/** A server whose member reads fail `failing` times, with timers that run by hand. */
async function server(failing: number) {
  const [{ createMemberNotices }] = await loaded;
  const sent: [string[], string, Record<string, unknown>][] = [];
  const timers: { ms: number; run: () => void }[] = [];
  const it = { failing, failingLinks: 0, held: Promise.resolve(), sent, timers };
  const { notifyMembersOf: tell, notifyReadersOf: tellReaders } = createMemberNotices({
    connected: () => ["ann", "bob", "cid", "dan"],
    linked: async (id) => {
      if (it.failingLinks > 0) { it.failingLinks--; throw new Error("no connection"); }
      return linked[id]!;
    },
    members: async (id) => {
      if (it.failing > 0) { it.failing--; throw new Error("no connection"); }
      await it.held;
      return members[id]!.map((userID) => ({ userID }));
    },
    notify: (users, type, payload) => void sent.push([users, type, payload]),
    random: () => 0.5,
    wait: (ms, run) => void timers.push({ ms, run }),
  });
  return Object.assign(it, {
    tell,
    tellReaders,
    /** Run the next timer and everything it started. */
    next: async () => {
      const timer = timers.shift()!;
      timer.run();
      await new Promise(setImmediate);
      return timer.ms;
    },
  });
}

async function failures(outcome: string) {
  const [, { metricsRegistry }] = await loaded;
  const { values } = await metricsRegistry.getSingleMetric("musubi_member_notice_failures_total")!.get();
  return values.find((value) => value.labels.outcome === outcome)?.value ?? 0;
}

test("every member hears of a change once, with its content", async () => {
  const it = await server(0);
  await it.tell(["family", "work", "family"], "event_updated", { id: "e" }, ["ann", "eve"]);
  assert.deepEqual(it.sent, [[["ann", "eve", "bob", "cid"], "event_updated", { id: "e" }]]);
  assert.equal(it.timers.length, 0);
});

test("a payload can depend on the calendars its reader is in", async () => {
  const it = await server(0);
  await it.tell(["family", "work"], "event_updated", (seen) => ({ calendars: [...seen] }), ["ann", "eve"]);
  assert.deepEqual(it.sent, [
    [["ann"], "event_updated", { calendars: ["family"] }],
    [["eve"], "event_updated", { calendars: [] }],
    [["bob"], "event_updated", { calendars: ["family", "work"] }],
    [["cid"], "event_updated", { calendars: ["work"] }],
  ]);
});

test("a failed notice is reported to the caller, and later asks the members to read again", async () => {
  const before = await failures("retrying");
  const it = await server(2);
  await assert.rejects(it.tell(["family"], "event_updated", { id: "e", title: "secret" }, ["eve"]), noConnection);
  assert.deepEqual(it.sent, []);
  assert.equal(await it.next(), 1_000);
  assert.deepEqual(it.sent, []);
  assert.equal(await it.next(), 5_000);
  assert.deepEqual(it.sent, [[["eve", "ann", "bob"], "external_sync", {}]]);
  assert.equal(it.timers.length, 0);
  assert.equal(await failures("retrying") - before, 2);
});

test("members of the calendars that still hold an event do not hear of its removal", async () => {
  const it = await server(0);
  await it.tell(["family"], "event_removed", { id: "e" }, [], async () => ["work"]);
  assert.deepEqual(it.sent, [[["ann"], "event_removed", { id: "e" }]]);
});

test("when it is unknown who still holds the event, nobody hears of a removal and all members read again", async () => {
  const it = await server(0);
  await assert.rejects(it.tell(["family"], "event_removed", { id: "e" }, [], async () => { throw new Error("no connection"); }), noConnection);
  assert.deepEqual(it.sent, []);
  await it.next();
  assert.deepEqual(it.sent, [[["ann", "bob"], "external_sync", {}]]);
});

test("changes that fail while a retry waits share it", async () => {
  const it = await server(3);
  await assert.rejects(it.tell(["family"], "event_updated", {}), noConnection);
  await assert.rejects(it.tell(["work"], "event_updated", {}), noConnection);
  await assert.rejects(it.tell(["family"], "event_removed", {}), noConnection);
  assert.equal(it.timers.length, 1);
  await it.next();
  assert.deepEqual(it.sent, [[["ann", "bob", "cid"], "external_sync", {}]]);
});

test("a change that fails during a retry gets one of its own", async () => {
  const it = await server(1);
  await assert.rejects(it.tell(["family"], "event_updated", {}), noConnection);
  let release!: () => void;
  it.held = new Promise((resolve) => { release = resolve; });
  await it.next();
  it.failing = 1;
  await assert.rejects(it.tell(["work"], "event_updated", {}), noConnection);
  assert.deepEqual([it.sent.length, it.timers.length], [0, 0]);
  release();
  await new Promise(setImmediate);
  assert.equal(it.sent.length, 1);
  assert.equal(await it.next(), 1_000);
  assert.deepEqual(it.sent[1], [["bob", "cid"], "external_sync", {}]);
});

test("when no try succeeds, everyone connected reads again, spread over time and without a hint of what changed", async () => {
  const before = await failures("gave_up");
  const it = await server(Infinity);
  await assert.rejects(it.tell(["family"], "event_updated", { title: "secret" }), noConnection);
  assert.deepEqual([await it.next(), await it.next(), await it.next()], [1_000, 5_000, 30_000]);
  assert.deepEqual(it.sent, []);
  assert.deepEqual(it.timers.map(({ ms }) => ms), [1_500, 1_500, 1_500, 1_500]);
  while (it.timers.length) await it.next();
  assert.deepEqual(it.sent, ["ann", "bob", "cid", "dan"].map((id) => [[id], "external_sync", {}]));
  assert.equal(await failures("gave_up") - before, 1);
  // The next failure starts over.
  await assert.rejects(it.tell(["family"], "event_updated", {}), noConnection);
  assert.equal(await it.next(), 1_000);
});

test("the readers of a calendar are the members of every calendar that shows its rows", async () => {
  const it = await server(0);
  assert.deepEqual(await it.tellReaders("family", "eve"), ["family", "work"]);
  assert.deepEqual(it.sent, [[["eve", "ann", "bob", "cid"], "external_sync", {}]]);
  assert.equal(it.timers.length, 0);
});

test("when the linked calendars cannot be read, later tries read them again", async () => {
  const it = await server(0);
  it.failingLinks = 2;
  await assert.rejects(it.tellReaders("family", "eve"), noConnection);
  assert.equal(await it.next(), 1_000);
  assert.deepEqual(it.sent, []);
  assert.equal(await it.next(), 5_000);
  assert.deepEqual(it.sent, [[["eve", "ann", "bob", "cid"], "external_sync", {}]]);
  assert.equal(it.timers.length, 0);
});

test("linked calendars that stay unreadable end in a read by everyone connected", async () => {
  const it = await server(0);
  it.failingLinks = Infinity;
  await assert.rejects(it.tellReaders("family", "eve"), noConnection);
  assert.deepEqual([await it.next(), await it.next(), await it.next()], [1_000, 5_000, 30_000]);
  while (it.timers.length) await it.next();
  assert.deepEqual(it.sent, ["ann", "bob", "cid", "dan"].map((id) => [[id], "external_sync", {}]));
});

test("a later try that serves several messages tells nobody of a calendar", async () => {
  const it = await server(2);
  it.failingLinks = 1;
  await assert.rejects(it.tell(["family"], "event_updated", { id: "e" }), noConnection);
  await assert.rejects(it.tell(["work"], "event_updated", { id: "f" }), noConnection);
  await assert.rejects(it.tellReaders("family", "eve"), noConnection);
  await it.next();
  assert.deepEqual(it.sent, [[["eve", "ann", "bob", "cid"], "external_sync", {}]]);
});
