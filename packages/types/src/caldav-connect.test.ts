import assert from "node:assert/strict";
import { CALDAV_NOT_ALLOWED_REASON, caldavConnectedAccount, caldavHasFailedCalendar, caldavNotAllowedTitle, caldavStillUnread, caldavUnreadTitle } from "./caldav-connect";

const unread = [{ name: "Work", reason: "Musubi is not allowed to read it." }];
const body = (connectedAccount: unknown) => ({ error: "Old text", requestId: "r", connectedAccount });

// An older server sends only the error text: nothing to read.
assert.equal(caldavConnectedAccount({ error: "Could not connect to CalDAV server" }), undefined);
assert.equal(caldavConnectedAccount(undefined), undefined);
assert.equal(caldavConnectedAccount(null), undefined);

const account = caldavConnectedAccount(body({ id: "a1", readCalendars: 2, unreadCalendars: unread }));
assert.deepEqual(account, { id: "a1", readCalendars: 2, unreadCalendars: unread });
const home = { name: "Home", reason: "x" };
assert.equal(caldavUnreadTitle(account!), "1 calendar could not be read");
assert.equal(caldavUnreadTitle({ id: "a1", readCalendars: 1, unreadCalendars: [...unread, home] }), "2 calendars could not be read");
// Nothing was read: said apart from a partial import.
assert.equal(caldavUnreadTitle({ id: "a1", readCalendars: 0, unreadCalendars: [...unread, home] }), "No calendar could be read");
assert.equal(caldavUnreadTitle({ id: "a1", readCalendars: 0, unreadCalendars: unread }), "The calendar could not be read");

// A malformed part is not half read: the whole field is ignored.
for (const broken of [
  { readCalendars: 1, unreadCalendars: unread },
  { id: "a1", readCalendars: -1, unreadCalendars: unread },
  { id: "a1", readCalendars: 1.5, unreadCalendars: unread },
  { id: "a1", readCalendars: 1, unreadCalendars: [] },
  { id: "a1", readCalendars: 1, unreadCalendars: [{ name: "Work" }] },
  { id: "a1", readCalendars: 1, unreadCalendars: [{ reason: "Musubi could not read it." }] },
  { id: "a1", readCalendars: 1, unreadCalendars: [{ name: " ", reason: "Musubi could not read it." }] },
  { id: " ", readCalendars: 1, unreadCalendars: unread },
  { id: "a1", readCalendars: 1, unreadCalendars: [null] },
  { id: "a1", readCalendars: 1, unreadCalendars: "Work" },
]) assert.equal(caldavConnectedAccount(body(broken)), undefined, JSON.stringify(broken));

// After a successful read of the account only a calendar it no longer has
// stays listed, with its reason; one name vouches for one entry.
const two = { id: "a1", readCalendars: 1, unreadCalendars: [unread[0]!, { name: "Work", reason: "Musubi could not read it." }, home] };
const of = (accountId: string, name: string, provider = "caldav") => ({ accountId, name, provider });
assert.equal(caldavStillUnread(account!, [of("a1", "Work")]), undefined);
assert.deepEqual(caldavStillUnread(two, [of("a1", "Work"), of("a1", "Home")]), {
  id: "a1", readCalendars: 3, unreadCalendars: [{ name: "Work", reason: "Musubi could not read it." }],
});
// A calendar of another account, or of another provider, vouches for nothing.
assert.deepEqual(caldavStillUnread(account!, [of("a2", "Work"), of("a1", "Work", "google")]), account);
assert.deepEqual(caldavStillUnread(account!, []), account);

// Calendars Musubi may not read, named by a connect that succeeded.
assert.equal(caldavNotAllowedTitle(account!), "Musubi may not read 1 calendar");
assert.equal(caldavNotAllowedTitle(two), "Musubi may not read 3 calendars");

// Each calendar on its own: only a failed read is a failure.
const notAllowedOnly = { id: "a", readCalendars: 1, unreadCalendars: [{ name: "Team", reason: CALDAV_NOT_ALLOWED_REASON }] };
assert.equal(caldavHasFailedCalendar(notAllowedOnly), false);
assert.equal(caldavHasFailedCalendar({ ...notAllowedOnly, unreadCalendars: [...notAllowedOnly.unreadCalendars, { name: "Work", reason: "Musubi could not read it." }] }), true);

console.log("caldav connect: 26 checks passed");
