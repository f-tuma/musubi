import assert from "node:assert/strict";
import { describeChange } from "./event_notifications";
import { drainPendingNotifications, planDeliveries, toEventChange, wants } from "./notification_dispatch";

// Two decisions decide whether this feature is useful or a reason to filter
// Musubi into a folder: what counts as news, and who hears about it.

const base = {
  end: new Date("2026-08-20T10:00:00Z"),
  id: "event-1",
  isAllDay: false,
  isCanceled: false,
  start: new Date("2026-08-20T09:00:00Z"),
  title: "Standup",
};

// ── What counts as news ──────────────────────────────────────────────────────

{
  // Editing the words is not news. This is the assertion that keeps a shared
  // calendar from mailing thirty people because somebody fixed a typo.
  assert.equal(
    describeChange(base, { ...base, title: "Standup (daily)" }),
    null,
  );
}

{
  const moved = describeChange(base, {
    ...base,
    end: new Date("2026-08-20T12:00:00Z"),
    start: new Date("2026-08-20T11:00:00Z"),
  });
  assert.equal(moved?.kind, "moved");
  assert.equal(
    moved?.wasStart,
    base.start.toISOString(),
    "a move says where from",
  );
}

{
  // The end moving alone is still a move — an hour becoming three changes
  // whether you can make it.
  const longer = describeChange(base, {
    ...base,
    end: new Date("2026-08-20T12:00:00Z"),
  });
  assert.equal(longer?.kind, "moved");
}

{
  const cancelled = describeChange(base, { ...base, isCanceled: true });
  assert.equal(cancelled?.kind, "cancelled");

  // Already cancelled and then edited: nothing further to announce.
  assert.equal(
    describeChange(
      { ...base, isCanceled: true },
      { ...base, isCanceled: true, title: "x" },
    ),
    null,
  );

  // Un-cancelling is silent by design — "it is back on" after "it is off"
  // reads as noise unless somebody asked for it.
  assert.equal(describeChange({ ...base, isCanceled: true }, base), null);
}

// ── Who hears about it ───────────────────────────────────────────────────────

{
  assert.equal(
    wants(null, "event_changed"),
    true,
    "no settings row means defaults",
  );
  assert.equal(
    wants({ eventChanged: false, pollDecided: true }, "event_changed"),
    false,
  );
  // A kind this build does not know is a newer server's row. Staying quiet is
  // the failure nobody notices; sending is the one that annoys somebody.
  assert.equal(wants(null, "something_later"), false);
}

{
  const row = (over: Record<string, unknown> = {}) => ({
    eligible: true,
    dueAt: new Date("2026-08-20T08:00:00Z"),
    email: "filip@example.com",
    hiddenPartsPhone: null,
    hiddenPartsWeb: null,
    id: "row-1",
    kind: "event_changed",
    name: "Filip",
    notificationEmails: null,
    payload: {
      isAllDay: false,
      kind: "moved",
      start: base.start.toISOString(),
      title: "Standup",
    },
    subjectID: "event-1",
    timezone: "Europe/Prague",
    userID: "user-1",
    ...over,
  });

  const denied = planDeliveries([row({ eligible: false })]);
  assert.deepEqual(denied.deliveries, []);
  assert.deepEqual(denied.discard, ["row-1"]);

  // A federated member may have no address to mail; the row is still cleared.
  const unreachable = planDeliveries([row({ email: null })]);
  assert.deepEqual(unreachable.deliveries, []);
  assert.deepEqual(unreachable.discard, ["row-1"]);

  // An email belongs to no device: it stops once the calendar is hidden on both.
  assert.deepEqual(planDeliveries([row({ hiddenPartsPhone: ["calendar"] })]).discard, []);
  const hidden = planDeliveries([row({ hiddenPartsPhone: ["calendar"], hiddenPartsWeb: ["calendar", "people"] })]);
  assert.deepEqual([hidden.deliveries, hidden.discard], [[], ["row-1"]]);

  // Two changes for one person are one email, not two.
  const { deliveries } = planDeliveries([
    row(),
    row({ id: "row-2", subjectID: "event-2" }),
  ]);
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0]!.changes.length, 2);
  assert.deepEqual(deliveries[0]!.ids, ["row-1", "row-2"]);
}

{
  // Somebody who switched it off still has their rows cleared, or the drain
  // re-reads them on every pass until the end of time.
  const { deliveries, discard } = planDeliveries([
    {
      eligible: true,
    dueAt: new Date(),
      email: "no@example.com",
      hiddenPartsPhone: [],
      hiddenPartsWeb: [],
      id: "row-9",
      kind: "event_changed",
      name: "Nope",
      notificationEmails: { eventChanged: false, pollDecided: true },
      payload: {
        isAllDay: false,
        kind: "moved",
        start: base.start.toISOString(),
        title: "x",
      },
      subjectID: "event-1",
      timezone: "UTC",
      userID: "user-2",
    },
  ]);
  assert.deepEqual(deliveries, []);
  assert.deepEqual(discard, ["row-9"]);
}

// ── On whose clock ───────────────────────────────────────────────────────────

{
  const payload = {
    isAllDay: false,
    kind: "moved" as const,
    start: "2026-08-20T09:00:00Z",
    title: "Standup",
    wasStart: "2026-08-20T07:00:00Z",
  };
  assert.match(toEventChange(payload, "Europe/Prague").when!, /11:00/);
  assert.match(toEventChange(payload, "America/New_York").when!, /05:00/);
}

{
  // An all-day event is a timezone-invariant DATE at UTC midnight. Rendering it
  // on the reader's clock would move a birthday to the day before.
  const birthday = {
    isAllDay: true,
    kind: "moved" as const,
    start: "2026-08-20T00:00:00Z",
    title: "Birthday",
  };
  for (const zone of ["Pacific/Auckland", "America/Los_Angeles"]) {
    assert.match(toEventChange(birthday, zone).when!, /20 August 2026/);
  }
}

console.log("event_notifications.test.ts ok");


async function dispatchRace() {
  const rows = ["first", "later"].map(id => ({
    id, userID: id, email: `${id}@example.test`, name: id, eligible: true,
    kind: "event_changed", dueAt: new Date(), hiddenPartsPhone: null, hiddenPartsWeb: null, notificationEmails: null,
    payload: { kind: "cancelled", title: "Private title", start: base.start.toISOString(), isAllDay: false },
    subjectID: id, timezone: "UTC",
  }));
  for (const change of ["deleted", "denied", "updated"] as const) {
    let sent = 0;
    let current = [...rows];
    const result = await drainPendingNotifications(new Date(), {
      canSendEmail: () => true,
      getDuePendingNotifications: async (_now, ids) => current.filter(row => !ids || ids.includes(row.id)),
      deletePendingNotifications: async ids => { current = current.filter(row => !ids.includes(row.id)); },
      sendEmail: async (_email, _subject, html) => {
        sent++;
        if (sent === 1) current = change === "deleted" ? current.filter(row => row.id !== "later") : current.map(row => row.id === "later" ? { ...row, eligible: change !== "denied", payload: { ...row.payload, title: "Fresh title" } } : row);
        else { assert.match(html, /Fresh title/); assert.doesNotMatch(html, /Private title/); }
      },
    });
    assert.equal(result.sent, change === "updated" ? 2 : 1);
    assert.equal(current.length, 0);
  }
}
void dispatchRace().catch(error => { console.error(error); process.exitCode = 1; });
