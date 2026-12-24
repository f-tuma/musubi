import assert from "node:assert/strict";
import { caldavConnectedAccount, caldavUnreadSummary } from "./caldav-connect";

const unread = [{ name: "Work", reason: "Musubi is not allowed to read it." }];
const body = (connectedAccount: unknown) => ({ error: "Old text", requestId: "r", connectedAccount });

// An older server sends only the error text: nothing to read.
assert.equal(caldavConnectedAccount({ error: "Could not connect to CalDAV server" }), undefined);
assert.equal(caldavConnectedAccount(undefined), undefined);
assert.equal(caldavConnectedAccount(null), undefined);

const account = caldavConnectedAccount(body({ id: "a1", readCalendars: 2, unreadCalendars: unread }));
assert.deepEqual(account, { id: "a1", readCalendars: 2, unreadCalendars: unread });
assert.equal(caldavUnreadSummary(account!), "Connected, but one calendar could not be read: “Work”.");
assert.equal(
  caldavUnreadSummary({ id: "a1", readCalendars: 0, unreadCalendars: [...unread, { name: "Home", reason: "x" }] }),
  "Connected, but no calendar could be read: “Work”, “Home”.",
);
assert.equal(
  caldavUnreadSummary({ id: "a1", readCalendars: 1, unreadCalendars: [...unread, { name: "Home", reason: "x" }] }),
  "Connected, but 2 calendars could not be read: “Work”, “Home”.",
);

// A malformed part is not half read: the whole field is ignored.
for (const broken of [
  { readCalendars: 1, unreadCalendars: unread },
  { id: "a1", readCalendars: -1, unreadCalendars: unread },
  { id: "a1", readCalendars: 1.5, unreadCalendars: unread },
  { id: "a1", readCalendars: 1, unreadCalendars: [] },
  { id: "a1", readCalendars: 1, unreadCalendars: [{ name: "Work" }] },
  { id: "a1", readCalendars: 1, unreadCalendars: [null] },
  { id: "a1", readCalendars: 1, unreadCalendars: "Work" },
]) assert.equal(caldavConnectedAccount(body(broken)), undefined, JSON.stringify(broken));

console.log("caldav connect: 14 checks passed");
