import { expect, it, vi } from "vitest";
import { CLIENT_VERSION_HEADER, EventSchema, type Event } from "@musubi/types";
import { held, lostBefore, refuse } from "@/test/changesServer";
import { AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY } from "expo-secure-store";
import { disk, secure, wipePhone } from "@/test/phone";
import { CLOSED_MS, DAY, FILE, app, changesOf, clock, contents, deleted, fresh, h, killPoints, me, never, other, outcome, saved, sent, server, serverRows, start, stored, titles, tombstones } from "@/test/restartedApp";

const table = Object.keys(killPoints).flatMap((point) => Object.keys(changesOf).map((change) =>
  ({ change: change as keyof typeof changesOf, point: point as keyof typeof killPoints })));

it.each(table)("sends a $change once when the app is killed $point", async ({ change, point }) => {
  const { after, make, shown } = changesOf[change];
  await killPoints[point](make);
  const lost = point === "before the write";
  const done = point === "after the change left the disk";
  expect(stored()).toEqual(lost || done ? [] : [{ count: 1, email: me.email, owner: me.id }]);
  const [first] = sent();
  // Nothing goes out, and nothing is shown, before it is on the disk.
  expect(first === undefined).toBe(lost);
  if (lost) expect(app.shown()).toEqual(["Saved"]);
  h.fetch.mockClear();

  await start();
  expect(app.shown()).toEqual(lost ? ["Saved"] : shown);
  expect(h.fetch).not.toHaveBeenCalled();
  await app.refresh();
  await app.idle();
  expect(app.shown()).toEqual(lost ? ["Saved"] : after);
  expect(server.writes).toBe(lost ? 0 : 1);
  expect(titles(serverRows())).toEqual(lost ? ["Saved"] : after);
  expect([stored(), app.failed()]).toEqual([[], []]);
  // The same key, the same person and, to the letter, the same body.
  expect(sent()).toEqual(lost || done ? [] : [first]);
});

it("repeats the request as it was, although the event looks different now", async () => {
  h.fetch.mockImplementation(never);
  void outcome(app.edit({ title: "Mine" }));
  await vi.waitFor(() => expect(h.fetch).toHaveBeenCalled());
  const [first] = sent();
  server.change(saved.id, { location: "Prague" });
  h.fetch.mockClear();
  await start();
  await app.refresh();
  await app.idle();
  expect(sent()[0]).toEqual(first);
  expect(server.rows.get(saved.id)).toMatchObject({ location: "Prague", title: "Mine" });
  expect([server.writes, app.failed()]).toEqual([1, []]);
});

it.each(Object.keys(changesOf) as (keyof typeof changesOf)[])("names the version that made a $0, after an update of the app too", async (change) => {
  h.fetch.mockImplementation(never);
  void outcome(changesOf[change].make());
  await vi.waitFor(() => expect(sent()).toHaveLength(1));
  const [first] = sent();
  expect(first.headers).toMatchObject({ [CLIENT_VERSION_HEADER]: "1.0.0" });
  h.fetch.mockClear();
  h.version = "2.0.0";
  await start();
  await app.refresh();
  await app.idle();
  expect(sent()).toEqual([first]);
  expect([app.shown(), server.writes, app.failed(), stored()]).toEqual([changesOf[change].after, 1, [], []]);
});

const ANOTHER_VERSION = "The server did not accept this change. It was made in another version of Musubi.";
it.each([
  [426, "Update Musubi to 2.0.0 or newer to continue. Your open draft has not been submitted.", ANOTHER_VERSION],
  // Only the server knows what is wrong with the body, so its words stand.
  [400, "The title is too long.", "The title is too long."],
])("keeps a change that the server refuses with %i after an update, until it is entered again", async (status, message, reason) => {
  h.fetch.mockImplementation(never);
  void outcome(app.edit({ title: "Mine" }));
  await vi.waitFor(() => expect(sent()).toHaveLength(1));
  h.version = "2.0.0";
  h.fetch.mockClear();
  await start();
  server.next = [refuse(status, { message })];
  await app.refresh();
  await app.idle();
  const listed = [{ op: { patch: { title: "Mine" }, reason, state: "refused" } }];
  expect(app.failed()).toMatchObject(listed);
  app.changes.resumeChanges();
  await start();
  await app.refresh();
  app.changes.resumeChanges();
  await app.idle();
  expect(app.failed()).toMatchObject(listed);
  expect([sent().length, server.writes, app.shown()]).toEqual([1, 0, ["Saved"]]);

  h.fetch.mockClear();
  await app.edit({ title: "Mine" });
  await app.idle();
  expect(sent().map(({ headers }) => headers)).toEqual([expect.objectContaining({ [CLIENT_VERSION_HEADER]: "2.0.0" })]);
  expect([app.shown(), server.writes, app.failed(), stored()]).toEqual([["Mine"], 1, [], []]);
});

it("keeps the order of a new event and its edits over a restart", async () => {
  h.fetch.mockImplementation(async () => lostBefore());
  expect(await outcome(app.add())).toBe("stored");
  expect(await outcome(app.edit({ title: "Newer" }, fresh))).toBe("stored");
  expect(await outcome(app.edit({ location: "Prague" }, fresh))).toBe("stored");
  expect(app.eventChanges.waiting(app.eventChanges.store.getState().state)).toEqual([fresh.id, fresh.id]);
  await start();
  expect(app.shown()).toEqual(["Newer", "Saved"]);
  await app.refresh();
  await app.idle();
  expect(server.seen[0]).toMatchObject({ method: "POST" });
  expect(server.seen.slice(1).every(({ method }) => method === "PATCH")).toBe(true);
  expect(server.rows.get(fresh.id)).toMatchObject({ location: "Prague", title: "Newer" });
  expect(server.seen.filter(({ method }) => method === "POST")).toHaveLength(1);
});

it("asks when the event changed elsewhere while the app was closed, and overwrites nothing", async () => {
  server.next = [lostBefore, lostBefore];
  await app.edit({ title: "Mine" });
  server.change(saved.id, { title: "Theirs" });
  await start();
  await app.refresh();
  await vi.waitFor(() => expect(app.failed()).toHaveLength(1));
  expect(app.failed()[0].op).toMatchObject({ patch: { title: "Mine" }, state: "conflict" });
  expect([server.rows.get(saved.id)!.title, server.writes, app.shown()]).toEqual(["Theirs", 0, ["Theirs"]]);
  // The question outlives the app too.
  await start();
  await app.refresh();
  expect(app.failed()).toHaveLength(1);
  app.eventChanges.insist(app.failed()[0].op);
  await app.idle();
  expect([server.rows.get(saved.id)!.title, server.writes, stored()]).toEqual(["Mine", 1, []]);
});

it("keeps what the server refused, with the reason, until the person decides", async () => {
  server.next = [refuse(422, { message: "The title is not allowed." })];
  await app.remove();
  await vi.waitFor(() => expect(app.failed()).toHaveLength(1));
  await start();
  await app.refresh();
  expect(app.failed()[0].op).toMatchObject({ patch: null, reason: expect.stringContaining("The title is not allowed."), state: "refused" });
  expect(server.seen).toHaveLength(1);
  app.eventChanges.dismiss(app.failed()[0].op);
  expect(stored()).toEqual([]);
});

/** Two requests without an answer; the next one rests for at least two seconds. */
async function editUnanswered(...answers: ReturnType<typeof refuse>[]) {
  server.next = answers.length ? answers : [lostBefore, lostBefore];
  await app.edit({ title: "Mine" });
  server.seen = [];
}

it("does not shorten the pause between two tries by a restart", async () => {
  await editUnanswered();
  for (const closedFor of [0, 100]) {
    await start(me, closedFor);
    await app.refresh();
    expect([server.seen, app.changes.unsavedChanges().count]).toEqual([[], 1]);
  }
  await start(me, CLOSED_MS);
  await app.refresh();
  await app.idle();
  expect(server.writes).toBe(1);
});

it.each([
  ["the person asked", () => app.changes.resumeChanges()],
  ["the network came back", () => app.changes.reconnectChanges()],
])("sends a resting change after a restart as soon as the server was read when %s meanwhile", async (_, sign) => {
  await editUnanswered();
  await start(me, 0);
  sign();
  expect(server.seen).toEqual([]);
  await app.refresh();
  await app.idle();
  expect(server.writes).toBe(1);
});

it("comes back when the server said, also after a restart, a lost network and a sign-in; only the person may ask earlier", async () => {
  await editUnanswered(refuse(503, { retryAfter: 120 }));
  expect(app.ops()[0]).toMatchObject({ attempts: 1, state: "unanswered" });
  app.changes.reconnectChanges();
  app.changes.setChangeOwner(null); app.changes.setChangeOwner(me);
  await app.refresh();
  await start(me, 1000);
  app.changes.reconnectChanges();
  await app.refresh();
  app.changes.reconnectChanges();
  app.changes.setChangeOwner(null); app.changes.setChangeOwner(me);
  await app.refresh();
  expect(server.seen).toEqual([]);
  app.changes.resumeChanges();
  await app.idle();
  expect(server.writes).toBe(1);
});

it("sends a resting change at once after a sign-in, once for each", async () => {
  await editUnanswered();
  await app.refresh();
  expect(server.seen).toEqual([]);
  app.changes.setChangeOwner(null);
  // Nobody is there to send it for, and that is no try.
  app.changes.reconnectChanges();
  expect(app.ops()[0].attempts).toBe(2);
  app.changes.setChangeOwner(me);
  server.next = [lostBefore];
  await app.refresh();
  await vi.waitFor(() => expect(app.ops()[0]).toMatchObject({ attempts: 3, state: "unanswered" }));
  await app.refresh();
  expect(server.seen).toHaveLength(1);
});

it("goes on at the next refresh when the disk did not let the changes go on at the first one", async () => {
  await editUnanswered();
  await start(me, 0);
  app.changes.resumeChanges();
  disk.beforeWrite(() => { throw new Error("disk I/O error"); });
  await app.refresh();
  expect(server.seen).toEqual([]);
  disk.beforeWrite(undefined);
  await app.refresh();
  await app.idle();
  expect(server.writes).toBe(1);
});

it("sends a resting change when the network is back", async () => {
  await editUnanswered();
  app.changes.reconnectChanges();
  await app.idle();
  expect(server.writes).toBe(1);
});

it("counts a request that was out when the network was lost as the first one without an answer", async () => {
  await editUnanswered();
  const { fault, release } = held();
  server.next = [async () => { await fault(lostBefore); return lostBefore(); }];
  vi.setSystemTime(Date.now() + CLOSED_MS);
  await app.refresh();
  await vi.waitFor(() => expect(server.seen).toHaveLength(1));
  app.changes.reconnectChanges();
  release();
  await vi.waitFor(() => expect(app.ops()[0].state).toBe("unanswered"));
  expect(app.ops()[0]).toMatchObject({ attempts: 3, failures: 1 });
});

/** One calendar account is busy for `forMs` on the server's clock, which shows `ahead` more than the phone's. */
function accountBusy(forMs: number, { ahead = 0, header = false } = {}) {
  const serverNow = Math.floor((Date.now() + ahead) / 1000) * 1000;
  return refuse(503, {
    code: "provider-busy", error: "Calendar writing is temporarily unavailable. No changes were saved. Try again shortly.",
    localCommitted: false, retryAt: new Date(serverNow + forMs).toISOString(), date: new Date(serverNow).toUTCString(),
    // A server up to 0.2.25 also named the wait in the header.
    ...(header && { retryAfter: forMs / 1000 }),
  });
}

it.each([false, true])("waits for a busy calendar account and sends the change once after it, also after a restart (Retry-After: %s)", async (header) => {
  await editUnanswered(accountBusy(3_600_000, { header }));
  expect(app.ops()[0]).toMatchObject({ attempts: 1, state: "unanswered" });
  expect(app.failed()).toEqual([]);
  await app.refresh();
  await start(me, 1_800_000);
  await app.refresh();
  expect(server.seen).toEqual([]);
  await start(me, 1_802_000);
  await app.refresh();
  await app.idle();
  expect([server.seen.length, server.writes]).toEqual([1, 1]);
});

it("does not hold a change of another event while one account is busy", async () => {
  await editUnanswered(accountBusy(3_600_000));
  await app.add();
  await app.idle().catch(() => {});
  expect(server.seen.map(({ method }) => method)).toEqual(["POST"]);
});

it.each([10 * 60_000, -10 * 60_000])("measures the wait of an account on the phone's clock when the server's shows %i ms more", async (ahead) => {
  await editUnanswered(accountBusy(60_000, { ahead }));
  await start(me, 58_000);
  await app.refresh();
  expect(server.seen).toEqual([]);
  await start(me, 4_000);
  await app.refresh();
  await app.idle();
  expect(server.writes).toBe(1);
});

it("sets no timer that is too long for the phone and would run at once", async () => {
  const timers = vi.spyOn(globalThis, "setTimeout");
  await editUnanswered(refuse(503, { retryAfter: 60 * DAY / 1000 }));
  const delays = timers.mock.calls.map(([, delay]) => delay ?? 0);
  timers.mockRestore();
  expect(Math.max(...delays)).toBe(2 ** 31 - 1);
});

it("never sends one person's changes as another's", async () => {
  server.next = [lostBefore, lostBefore];
  await app.edit({ title: "Mine" });
  server.seen = [];
  await start(other);
  await app.refresh();
  app.changes.resumeChanges();
  expect([app.shown(), server.seen, app.changes.unsavedChanges().count]).toEqual([["Saved"], [], 0]);
  expect(app.changes.keptChanges()).toEqual([{ count: 1, email: me.email, owner: me.id }]);
  // Theirs stand beside them, and go out on their own.
  await app.edit({ location: "Prague" });
  expect([server.seen.map(({ user }) => user), stored()]).toEqual([[other.userId], [{ count: 1, email: me.email, owner: me.id }]]);
  await start(me);
  await app.refresh();
  await app.idle();
  expect(server.rows.get(saved.id)).toMatchObject({ location: "Prague", title: "Mine" });
  expect(server.seen.at(-1)!.user).toBe(me.userId);
});

it("sends nothing after a start without anybody signed in", async () => {
  server.next = [lostBefore, lostBefore];
  await app.edit({ title: "Mine" });
  server.seen = [];
  await start(null);
  await app.refresh();
  app.changes.resumeChanges();
  expect([server.seen, app.changes.keptChanges().map(({ count }) => count)]).toEqual([[], [1]]);
  app.changes.discardKept(me.id);
  expect(stored()).toEqual([]);
});

const discards = async () => {
  app.changes.discardBlocked();
  expect(app.blocked()).toBeNull();
  expect(await outcome(app.edit({ title: "Again" }))).toBe("stored");
  expect(server.rows.get(saved.id)!.title).toBe("Again");
};
const NOT_IN_USE = "This phone cannot read its unsent changes, so nothing new was changed.";

it.each([["another", "another-installation"], ["no", null]])("does not send changes from a backup, whose phone has %s key", async (_, key) => {
  server.next = [lostBefore, lostBefore];
  await app.edit({ title: "Mine" });
  server.seen = [];
  const [name] = [...secure.values().keys()];
  if (key) secure.values().set(name, key); else secure.values().delete(name);
  await start();
  await app.refresh();
  expect([app.blocked(), app.shown(), server.seen]).toEqual(["backup", ["Saved"], []]);
  expect(app.changes.blockedChanges()).toEqual({ count: 1, emails: [me.email] });
  expect(await outcome(app.edit({ title: "Two" }))).toBe(NOT_IN_USE);
  // Nothing goes until the person says so.
  expect([stored().length, server.seen]).toEqual([1, []]);
  await discards();
});

it("takes over a file from a backup that holds no changes", async () => {
  await app.edit({ title: "Mine" });
  secure.values().clear();
  await start();
  expect(app.blocked()).toBeNull();
  expect(await outcome(app.edit({ title: "Two" }, { ...saved, title: "Mine", revision: 2 }))).toBe("stored");
  expect(secure.values().size).toBe(1);
});

it("waits while the phone is locked, and does not take the key for lost", async () => {
  server.next = [lostBefore, lostBefore];
  await app.edit({ title: "Mine" });
  server.seen = [];
  secure.lock();
  await start();
  await app.refresh();
  expect([app.blocked(), server.seen]).toEqual(["unavailable", []]);
  expect(await outcome(app.edit({ title: "Two" }))).toBe(NOT_IN_USE);
  secure.lock(false);
  expect(app.changes.resumeChanges()).toBe(true);
  // Found, but not compared with the server yet.
  expect([app.blocked(), app.shown(), server.seen]).toEqual([null, ["Mine"], []]);
  await app.refresh();
  await app.idle();
  expect(server.rows.get(saved.id)!.title).toBe("Mine");
});

it("says that the file is damaged and leaves it where it is", async () => {
  await app.edit({ title: "Mine" });
  disk.closeAll();
  disk.write(FILE, "not a database, but something that somebody may still want to look at".repeat(40));
  await start();
  await app.refresh();
  expect([app.blocked(), app.changes.blockedChanges(), disk.exists(FILE)]).toEqual(["unreadable", { count: null, emails: [] }, true]);
  expect(await outcome(app.add())).toBe(NOT_IN_USE);
  app.changes.discardBlocked();
  expect([app.blocked(), await outcome(app.add())]).toEqual([null, "stored"]);
});

it.each([
  ["is cut off", (text: string) => text.slice(0, -20)],
  ["has a state that is not known", (text: string) => text.replace(/"state":"(unanswered|queued|sending)"/, '"state":"later"')],
  ["has lost its item", (text: string) => JSON.stringify({ ...JSON.parse(text), item: undefined })],
  ["has lost what its first request was made from", (text: string) => JSON.stringify({ ...JSON.parse(text), asked: undefined })],
  ["does not say which version made it", (text: string) => text.replace('"madeBy":"1.0.0",', "")],
  ["has an item that is no event", (text: string) => text.replace(/"start":"[^"]*"/g, '"start":"some day"')],
])("keeps a stored change that %s, says so, and sends nothing", async (_, damage) => {
  server.next = [lostBefore, lostBefore];
  await app.edit({ title: "Mine" });
  server.seen = [];
  const text = JSON.stringify(contents()[0]);
  const damaged = damage(text);
  expect(damaged).not.toBe(text);
  disk.sql(FILE, "UPDATE change SET content = ?", damaged);
  await start();
  await app.refresh();
  app.changes.resumeChanges();
  expect([app.blocked(), app.shown(), server.seen, stored().length]).toEqual(["unreadable", ["Saved"], [], 1]);
  // Signing out does not throw away what nobody was asked about.
  app.changes.endChanges();
  expect(stored()).toHaveLength(1);
  await discards();
});

it.each([
  ["has lost its key", "DELETE FROM installation"],
  ["has tables and no version", "PRAGMA user_version = 0"],
])("does not send from a file that %s", async (_, damage) => {
  server.next = [lostBefore, lostBefore];
  await app.edit({ title: "Mine" });
  server.seen = [];
  disk.sql(FILE, damage);
  await start();
  await app.refresh();
  expect([app.blocked(), server.seen, stored().length]).toEqual(["unreadable", [], 1]);
  await discards();
});

it("goes on without a restart when the file can be read again", async () => {
  server.next = [lostBefore, lostBefore];
  await app.edit({ title: "Mine" });
  disk.sql(FILE, "PRAGMA user_version = 2");
  await start();
  await app.refresh();
  expect(app.blocked()).toBe("newer");
  disk.sql(FILE, "PRAGMA user_version = 1");
  expect(app.changes.resumeChanges()).toBe(true);
  await app.refresh();
  await app.idle();
  expect(server.rows.get(saved.id)!.title).toBe("Mine");
});

it("keeps the key of the installation out of backups and off other phones", async () => {
  await app.edit({ title: "Mine" });
  const [name] = [...secure.values().keys()];
  expect(secure.optionsOf(name)).toEqual({ keychainAccessible: AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY });
});

it("counts no attempt and sends nothing before the server was read, also of a change made meanwhile", async () => {
  server.next = [refuse(422, { message: "No." })];
  await app.remove();
  await vi.waitFor(() => expect(app.failed()).toHaveLength(1));
  await start();
  server.seen = [];
  expect(await outcome(app.add())).toBe("stored");
  expect(server.seen).toEqual([]);
  await start();
  const attempts = () => app.ops().map((op) => op.attempts);
  const before = attempts();
  app.changes.resumeChanges();
  await new Promise((resolve) => setImmediate(resolve));
  expect([attempts(), server.seen]).toEqual([before, []]);
  await app.refresh();
  await app.idle();
  expect([server.writes, titles(serverRows())]).toEqual([1, ["New", "Saved"]]);
});

it("leaves changes of a newer version of the app alone", async () => {
  server.next = [lostBefore, lostBefore];
  await app.edit({ title: "Mine" });
  server.seen = [];
  disk.sql(FILE, "PRAGMA user_version = 2");
  await start();
  await app.refresh();
  expect([app.blocked(), server.seen]).toEqual(["newer", []]);
  // The update brings them back.
  disk.sql(FILE, "PRAGMA user_version = 1");
  await start();
  await app.refresh();
  await app.idle();
  expect(server.rows.get(saved.id)!.title).toBe("Mine");
});

it("refuses a change that the full disk does not take, and shows and sends nothing of it", async () => {
  server.next = [lostBefore, lostBefore];
  await app.edit({ title: "Mine" });
  server.seen = [];
  disk.fill();
  const long = "x".repeat(20_000);
  expect(await outcome(app.edit({ description: long }))).toBe("This phone could not store the change, so it was not made. Free some space and try again.");
  expect([app.shown(), server.seen, app.ops().length]).toEqual([["Mine"], [], 1]);
  expect(JSON.stringify(contents()[0])).not.toContain(long);
  disk.fill(false);
  await app.edit({ description: long });
  app.changes.resumeChanges();
  await app.idle();
  expect(server.rows.get(saved.id)).toMatchObject({ description: long, title: "Mine" });
});

it("writes nothing more under a change whose answer could not be stored, and repeats it after a restart", async () => {
  disk.beforeWrite((sql) => { if (sql.startsWith("DELETE FROM change")) throw new Error("disk I/O error"); });
  expect(await outcome(app.edit({ title: "Mine" }))).toBe("stored");
  expect([server.writes, stored().length]).toEqual([1, 1]);
  const [{ key }] = server.seen;
  await start();
  await app.refresh();
  await app.idle();
  expect([server.writes, server.seen.map((seen) => seen.key), stored()]).toEqual([1, [key, key], []]);
});

/** A new event whose first request went out `days` ago by the time of the server. */
async function oldCreate(days: number) {
  server.next = [(run) => { run(); return never(); }];
  void outcome(app.add());
  await vi.waitFor(() => expect(server.writes).toBe(1));
  clock.now = new Date(clock.now.getTime() + days * DAY);
  server.seen = [];
}

it("asks before a new event is made again that the server has forgotten", async () => {
  await oldCreate(31);
  server.rows.delete(fresh.id);
  await start();
  await app.refresh();
  await vi.waitFor(() => expect(app.failed()).toHaveLength(1));
  expect(app.failed()[0].op).toMatchObject({ reason: "The server does not have it.", state: "gone" });
  expect([server.seen, app.shown()]).toEqual([[], ["Saved"]]);
});

it("looks a new event up when it is not known how old its first request is", async () => {
  wipePhone();
  await start();
  server.next = [lostBefore];
  // The open editor says it, and still has the draft.
  expect(await outcome(app.add())).toBe("The server does not have it.");
  expect([server.writes, app.shown(), stored()]).toEqual([0, ["Saved"], []]);
});

it("says when the server still knows that the old new event was deleted", async () => {
  await oldCreate(31);
  server.rows.delete(fresh.id);
  tombstones.set(fresh.id, new Date(clock.now.getTime() - 2 * DAY));
  await start();
  await app.refresh();
  await vi.waitFor(() => expect(app.failed()).toHaveLength(1));
  expect([app.failed()[0].op.reason, server.seen]).toEqual(["It was deleted on the server.", []]);
});

it("finds an old new event that the server has, and does not make it again", async () => {
  await oldCreate(31);
  await start();
  await app.refresh();
  await app.idle();
  expect([server.seen, server.writes, app.failed(), app.shown(), stored()]).toEqual([[], 1, [], ["New", "Saved"], []]);
});

it("counts the age of a change by the server, whatever the clock of the phone says", async () => {
  await oldCreate(1);
  vi.useFakeTimers({ now: new Date("2031-01-01"), toFake: ["Date", "performance"] });
  await start();
  await app.refresh();
  await app.idle();
  // Repeated, not looked up: a day is within what the server remembers.
  expect([server.seen.length, server.writes]).toEqual([1, 1]);
});

it("looks an old new event up also when the clock of the phone went back", async () => {
  await oldCreate(31);
  server.rows.delete(fresh.id);
  vi.useFakeTimers({ now: new Date("2020-01-01"), toFake: ["Date", "performance"] });
  await start();
  await app.refresh();
  await vi.waitFor(() => expect(app.failed()).toHaveLength(1));
  expect(server.seen).toEqual([]);
});

it("sends an old edit only against the revision it was made on", async () => {
  server.next = [lostBefore, lostBefore];
  await app.edit({ title: "Mine" });
  clock.now = new Date(clock.now.getTime() + 90 * DAY);
  server.remembersKeys = false;
  await start();
  await app.refresh();
  await app.idle();
  expect([server.rows.get(saved.id)!.title, server.writes, server.seen.at(-1)!.body.expectedRevision]).toEqual(["Mine", 1, 1]);
});

const rowWrites = (sql: string) => /^\s*INSERT\b.*\bchange\b/is.test(sql);
const second = { ...saved, id: "00000000-0000-4000-8000-000000000004", title: "Second" } as Event;

/** Two changes of one event and one of another, none of which has its answer. */
async function threeWaiting() {
  server.rows.set(second.id, JSON.parse(JSON.stringify(second)));
  await app.refresh();
  h.fetch.mockImplementation(never);
  void outcome(app.edit({ title: "First" }));
  void outcome(app.edit({ location: "Brno", title: "First" }));
  void outcome(app.edit({ title: "Other" }, second));
  await vi.waitFor(() => expect(contents()).toHaveLength(3));
}
/** Someone else's change of a field that none of them touches. The next edit takes it in, and both rows of the event say it. */
const othersChange = () => { server.change(saved.id, { url: "https://example.test/" }); return app.refresh(); };
const nextEdit = () => app.edit({ description: "Third" }, EventSchema.parse(server.rows.get(saved.id)));

it("has the step before it whole when the app is killed at the second row of a step", async () => {
  await threeWaiting();
  await othersChange();
  const before = contents();
  let rows = 0;
  disk.beforeWrite((sql) => { if (rowWrites(sql) && ++rows === 2) throw new Error("killed"); });
  expect(await outcome(nextEdit())).toContain("could not store the change");
  expect(rows).toBe(2);
  expect(contents()).toEqual(before);
  await start();
  expect(app.eventChanges.store.getState().blocked).toBeNull();
  expect(app.ops().map((op) => [op.id, op.patch])).toEqual(before.map(({ op }) => [op.id, op.patch]));
});

it("writes only the rows that a step changed", async () => {
  await threeWaiting();
  let rows = 0;
  const rowsOf = (make: () => Promise<unknown>) => { rows = 0; void outcome(make()); return rows; };
  disk.beforeWrite((sql) => { if (rowWrites(sql)) rows += 1; });
  // Of three rows: the one that is new, then the one that takes the edit in.
  expect(rowsOf(() => app.edit({ location: "Praha", title: "Other" }, second))).toBe(1);
  expect(rowsOf(() => app.edit({ location: "Plzeň", title: "Other" }, second))).toBe(1);
  await othersChange();
  // The two rows of the event for the new document, and one for the edit.
  expect(rowsOf(nextEdit)).toBe(3);
  expect(rowsOf(nextEdit)).toBe(0);
});

it.each([
  // Only the one that is new.
  { back: 999, written: 1 },
  // Also the three that waited, since the times of each move.
  { back: 1_000, written: 4 },
])("writes $written rows for a new change when the clock went back by $back ms", async ({ back, written }) => {
  await threeWaiting();
  let rows = 0;
  disk.beforeWrite((sql) => { if (rowWrites(sql)) rows += 1; });
  vi.setSystemTime(Date.now() - back);
  void outcome(app.edit({ location: "Praha", title: "Other" }, second));
  expect(rows).toBe(written);
});

it("takes a new event for older, never for younger, when the time of the server could not be stored", async () => {
  clock.now = new Date(clock.now.getTime() + 29.5 * DAY);
  disk.beforeWrite((sql) => { if (sql.includes("server_time")) throw new Error("disk I/O error"); });
  await app.refresh();
  // Stored with the time that the disk knows: older than it is.
  server.next = [(run) => { run(); return never(); }];
  void outcome(app.add());
  await vi.waitFor(() => expect(server.writes).toBe(1));
  server.rows.delete(fresh.id);
  server.seen = [];
  await start();
  await app.refresh();
  await vi.waitFor(() => expect(app.failed()).toHaveLength(1));
  // Looked up, not made again.
  expect([server.seen, app.failed()[0].op.state]).toEqual([[], "gone"]);
});

it("looks an old new event up also while the time of the server cannot be stored", async () => {
  await oldCreate(31);
  server.rows.delete(fresh.id);
  await start();
  disk.beforeWrite((sql) => { if (sql.includes("server_time")) throw new Error("disk I/O error"); });
  await app.refresh();
  await vi.waitFor(() => expect(app.failed()).toHaveLength(1));
  expect([server.seen, app.failed()[0].op.state]).toEqual([[], "gone"]);
});
