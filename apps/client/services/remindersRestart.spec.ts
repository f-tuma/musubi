import { expect, it, vi } from "vitest";
import { type Event } from "@musubi/types";
import { lostBefore, refuse } from "@/test/changesServer";
import { disk } from "@/test/phone";
import { DAY, anHour, app, calendar, clock, contents, deleted, fresh, h, killPoints, me, never, other, outcome, reminders, saved, server, start, stored, tenMinutes, tombstones } from "@/test/restartedApp";
import type { Reminder } from "./storedChanges";

const changesWithReminder = {
  create: { id: fresh.id, make: () => app.add(fresh, tenMinutes) },
  edit: { id: saved.id, make: () => app.edit({ title: "Mine" }, saved, tenMinutes) },
};
const reminderKills = {
  ...killPoints,
  "before the reminder arrived": async (make: () => Promise<unknown>) => {
    h.remind.mockImplementation(never);
    void outcome(make());
    await vi.waitFor(() => expect(h.remind).toHaveBeenCalled());
  },
  "after the reminder arrived": async (make: () => Promise<unknown>) => {
    h.remind.mockImplementation(({ id }: Event, rule: Reminder) => { reminders.set(id, rule); return never(); });
    void outcome(make());
    await vi.waitFor(() => expect(h.remind).toHaveBeenCalled());
  },
};
it.each(Object.keys(reminderKills).flatMap((point) => Object.keys(changesWithReminder).map((change) =>
  ({ change: change as keyof typeof changesWithReminder, point: point as keyof typeof reminderKills }))),
)("sets the reminder of a $change when the app is killed $point", async ({ change, point }) => {
  const { id, make } = changesWithReminder[change];
  await reminderKills[point](make);
  const lost = point === "before the write";
  await start();
  await app.refresh();
  await app.idle();
  expect([...reminders]).toEqual(lost ? [] : [[id, tenMinutes]]);
  expect([server.writes, stored(), app.eventChanges.waitingReminder(id)]).toEqual([lost ? 0 : 1, [], undefined]);
});

it("sets the reminder of a waiting event only when the event is saved, and says nothing about it", async () => {
  server.next = [lostBefore, lostBefore];
  expect(await outcome(app.add(fresh, tenMinutes))).toBe("stored");
  expect([h.remind.mock.calls, app.eventChanges.waitingReminder(fresh.id)]).toEqual([[], tenMinutes]);
  h.toast.mockClear();
  app.changes.resumeChanges();
  await app.idle();
  expect(h.remind).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: fresh.id, revision: 1 }), tenMinutes);
  expect(h.toast).not.toHaveBeenCalled();
});

it("takes the reminder that was chosen last for an event that waits, also the one of its calendar", async () => {
  server.next = [lostBefore, lostBefore];
  await app.edit({ title: "Mine" }, saved, tenMinutes);
  // The title is what already waits, so only the reminder is new. The change
  // that may have arrived is not altered: the reminder follows it.
  await app.edit({ title: "Mine" }, saved, anHour);
  expect(contents().map(({ op }) => [op.patch, op.along])).toEqual([[{ title: "Mine" }, tenMinutes], [{}, anHour]]);
  await app.edit({ title: "Mine" }, saved, null);
  expect(contents().map(({ op }) => op.along)).toEqual([tenMinutes, null]);
  await start();
  expect(app.eventChanges.waitingReminder(saved.id)).toBeNull();
  await app.refresh();
  await app.idle();
  expect([[...reminders], server.writes]).toEqual([[[saved.id, null]], 1]);
});

it("sets the newer reminder too when it is chosen while the older one is on its way", async () => {
  const gate = Promise.withResolvers<void>();
  h.remind.mockImplementationOnce(async ({ id }: Event, rule: Reminder) => { await gate.promise; reminders.set(id, rule); });
  const first = app.edit({ title: "Mine" }, saved, tenMinutes);
  await vi.waitFor(() => expect(h.remind).toHaveBeenCalledOnce());
  const second = app.edit({ title: "Mine" }, saved, anHour);
  gate.resolve();
  await Promise.all([first, second]);
  await app.idle();
  expect([reminders.get(saved.id), server.writes, stored()]).toEqual([anHour, 1, []]);
});

it("asks again for a reminder whose answer was lost, and does not save the event twice", async () => {
  h.remind.mockRejectedValueOnce(new TypeError("Network request failed"));
  await app.edit({ title: "Mine" }, saved, tenMinutes);
  await app.idle();
  expect([reminders.get(saved.id), server.writes, h.remind.mock.calls.length]).toEqual([tenMinutes, 1, 2]);
});

it("says that the server refused the reminder, and does not hold the saved event back", async () => {
  h.remind.mockRejectedValue(new Error("No."));
  expect(await outcome(app.edit({ title: "Mine" }, saved, tenMinutes))).toBe("stored");
  await app.idle();
  expect([server.writes, stored(), h.remind.mock.calls.length]).toEqual([1, [], 1]);
  expect(h.toast).toHaveBeenCalledExactlyOnceWith({ message: "Event saved, but the reminder could not be scheduled." });
});

it("sets no reminder for a change that is not saved, and makes the new copy with it", async () => {
  server.next = [lostBefore, lostBefore, () => { server.remove(saved.id); return refuse(404)(); }];
  await app.edit({ title: "Mine" }, saved, tenMinutes);
  app.changes.resumeChanges();
  await vi.waitFor(() => expect(app.failed()).toHaveLength(1));
  expect(h.remind).not.toHaveBeenCalled();
  const [failed] = app.failed();
  await app.recreate(failed);
  expect([...reminders.values()]).toEqual([tenMinutes]);
  expect(reminders.has(saved.id)).toBe(false);
  app.eventChanges.dismiss(failed.op);
  expect([app.eventChanges.waitingReminder(saved.id), stored()]).toEqual([undefined, []]);
});

it("sets the reminder of an old new event that it finds on the server", async () => {
  server.next = [(run) => { run(); return never(); }];
  void outcome(app.add(fresh, tenMinutes));
  await vi.waitFor(() => expect(server.writes).toBe(1));
  clock.now = new Date(clock.now.getTime() + 31 * DAY);
  await start();
  await app.refresh();
  await app.idle();
  expect([[...reminders], server.writes]).toEqual([[[fresh.id, tenMinutes]], 1]);
});

it("takes neither the change nor its reminder when the disk is full", async () => {
  disk.beforeWrite(() => { throw new Error("database or disk is full"); });
  expect(await outcome(app.edit({ title: "Mine" }, saved, tenMinutes))).toContain("could not store the change");
  expect(app.eventChanges.waitingReminder(saved.id)).toBeUndefined();
  disk.beforeWrite(undefined);
  await app.edit({ title: "Mine" });
  expect(h.remind).not.toHaveBeenCalled();
});

it("sets a reminder at once when nothing else of the event was changed", async () => {
  await app.edit({}, saved, tenMinutes);
  expect([[...reminders], server.seen]).toEqual([[[saved.id, tenMinutes]], []]);
});

/** Of a saved event that has nothing else to save. */
const onlyReminder = (rule: Reminder = tenMinutes) => app.edit({}, saved, rule);
const noAnswer = () => new TypeError("Network request failed");
const refusal = (status: number, message: string) => Object.assign(new Error(message), { status });

it("keeps a reminder that was chosen without a connection, and sends nothing else once there is one", async () => {
  h.remind.mockRejectedValue(noAnswer());
  expect(await outcome(onlyReminder())).toBe("stored");
  expect(h.toast).toHaveBeenLastCalledWith({ message: "The reminder is stored on this phone and is sent when the server can be reached." });
  expect([app.eventChanges.waitingReminder(saved.id), app.changes.unsavedChanges().count, app.shown()]).toEqual([tenMinutes, 1, ["Saved"]]);
  await start();
  expect(app.eventChanges.waitingReminder(saved.id)).toEqual(tenMinutes);
  h.remind.mockClear();
  await app.refresh();
  await app.idle();
  expect([[...reminders], h.remind.mock.calls.length, server.seen, stored()]).toEqual([[[saved.id, tenMinutes]], 1, [], []]);
});

it.each(["before the write", "before the reminder arrived", "after the reminder arrived"] as const)("sets only a reminder when the app is killed %s", async (point) => {
  await reminderKills[point](() => onlyReminder());
  await start();
  await app.refresh();
  await app.idle();
  expect([[...reminders], server.seen, stored()]).toEqual([point === "before the write" ? [] : [[saved.id, tenMinutes]], [], []]);
});

it("does not ask about a reminder when someone else changed the event", async () => {
  h.remind.mockRejectedValue(noAnswer());
  await onlyReminder();
  server.change(saved.id, { title: "Theirs" });
  await start();
  await app.refresh();
  await app.idle();
  expect([[...reminders], app.failed(), app.shown()]).toEqual([[[saved.id, tenMinutes]], [], ["Theirs"]]);
});

it("keeps a reminder that the server refused until the person decides", async () => {
  h.remind.mockRejectedValue(noAnswer());
  await onlyReminder();
  await start();
  h.remind.mockRejectedValueOnce(refusal(422, "No."));
  await app.refresh();
  await vi.waitFor(() => expect(app.failed()).toHaveLength(1));
  await start();
  await app.refresh();
  const [{ op }] = app.failed();
  expect([op.state, op.along, app.eventChanges.waitingReminder(saved.id), reminders.size]).toEqual(["refused", tenMinutes, undefined, 0]);
  app.eventChanges.retry(op);
  await app.idle();
  expect([[...reminders], stored()]).toEqual([[[saved.id, tenMinutes]], []]);
});

it("does not send a reminder whose event was deleted by someone else, and says so", async () => {
  h.remind.mockRejectedValue(noAnswer());
  await onlyReminder();
  server.remove(saved.id);
  tombstones.set(saved.id, clock.now);
  await start();
  // The server would take it.
  h.remind.mockClear();
  await app.refresh();
  await vi.waitFor(() => expect(app.failed()).toHaveLength(1));
  expect([app.failed()[0].op.state, h.remind.mock.calls, reminders.size]).toEqual(["gone", [], 0]);
});

it("says so too when only the server knows yet that the event was deleted", async () => {
  h.remind.mockRejectedValue(noAnswer());
  await onlyReminder();
  await start();
  h.remind.mockRejectedValue(refusal(404, "Not found."));
  await app.refresh();
  await vi.waitFor(() => expect(app.failed()).toHaveLength(1));
  expect([app.failed()[0].op.state, reminders.size]).toEqual(["gone", 0]);
});

it("does not take a reminder that the disk has no room for", async () => {
  disk.beforeWrite(() => { throw new Error("database or disk is full"); });
  expect(await outcome(onlyReminder())).toContain("could not store the change");
  expect([app.ops(), h.remind.mock.calls]).toEqual([[], []]);
});

it("does not set the reminder of one person for another", async () => {
  h.remind.mockRejectedValue(noAnswer());
  await onlyReminder();
  await start(other);
  h.remind.mockClear();
  await app.refresh();
  await app.idle();
  expect([h.remind.mock.calls, stored()]).toEqual([[], [{ count: 1, email: me.email, owner: me.id }]]);
});

it("does not set the reminder of a change that was refused with a later change", async () => {
  server.next = [lostBefore, lostBefore];
  await app.edit({ title: "Mine" }, saved, tenMinutes);
  await app.edit({ location: "Brno", title: "Mine" });
  await start();
  server.next = [refuse(422)];
  await app.refresh();
  await app.idle();
  expect(server.rows.get(saved.id)).toMatchObject({ location: "Brno", title: "Saved" });
  expect([h.remind.mock.calls, app.failed().map(({ op }) => [op.state, op.along])]).toEqual([[], [["refused", tenMinutes]]]);
});

it("tells in the form that the server refused a reminder", async () => {
  h.remind.mockRejectedValueOnce(refusal(422, "No."));
  expect(await outcome(onlyReminder())).toContain("No.");
  expect([app.ops(), stored(), h.toast.mock.calls]).toEqual([[], [], []]);
});

it("tells everyone who chose the same reminder that the new event was refused", async () => {
  server.next = [lostBefore, lostBefore];
  await app.add();
  const gate = Promise.withResolvers<void>();
  server.next = [() => gate.promise.then(refuse(422))];
  app.changes.resumeChanges();
  await vi.waitFor(() => expect(app.ops()[0].state).toBe("sending"));
  // Equal rules, as two forms or the disk give them.
  const choices = [{ ...tenMinutes }, { ...tenMinutes }].map((rule) => outcome(app.edit({}, fresh, rule)));
  gate.resolve();
  expect(await Promise.all(choices)).toEqual([expect.not.stringMatching("stored"), expect.not.stringMatching("stored")]);
  expect(app.failed().map(({ op }) => [op.state, op.along])).toEqual([["refused", tenMinutes]]);
});
