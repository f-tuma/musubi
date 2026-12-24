import assert from "node:assert/strict";
import { caldavConnectedAccount, caldavHasFailedCalendar, caldavNotAllowedTitle, caldavStillUnread, caldavUnreadTitle } from "./caldav-connect";

const unread = [{ name: "Work", code: "not_allowed" as const, reason: "Musubi is not allowed to read it." }];
const body = (connectedAccount: unknown) => ({ error: "Old text", requestId: "r", connectedAccount });

// An older server sends only the error text: nothing to read.
assert.equal(caldavConnectedAccount({ error: "Could not connect to CalDAV server" }), undefined);
assert.equal(caldavConnectedAccount(undefined), undefined);
assert.equal(caldavConnectedAccount(null), undefined);

const account = caldavConnectedAccount(body({ id: "a1", readCalendars: 2, unreadCalendars: unread }));
assert.deepEqual(account, { id: "a1", readCalendars: 2, unreadCalendars: unread });
const home = { name: "Home", code: "failed" as const, reason: "x" };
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
  { id: "a1", readCalendars: 1, unreadCalendars: [{ code: "failed", reason: "Musubi could not read it." }] },
  { id: "a1", readCalendars: 1, unreadCalendars: [{ name: " ", code: "failed", reason: "Musubi could not read it." }] },
  { id: " ", readCalendars: 1, unreadCalendars: unread },
  { id: "a1", readCalendars: 1, unreadCalendars: [null] },
  { id: "a1", readCalendars: 1, unreadCalendars: "Work" },
]) assert.equal(caldavConnectedAccount(body(broken)), undefined, JSON.stringify(broken));

// After a successful read of the account only a calendar it no longer has
// stays listed, with its reason; one name vouches for one entry.
const two = { id: "a1", readCalendars: 1, unreadCalendars: [unread[0]!, { name: "Work", code: "failed", reason: "Musubi could not read it." }, home] };
const of = (accountId: string, name: string, provider = "caldav") => ({ accountId, name, provider });
assert.equal(caldavStillUnread(account!, [of("a1", "Work")]), undefined);
assert.deepEqual(caldavStillUnread(two, [of("a1", "Work"), of("a1", "Home")]), {
  id: "a1", readCalendars: 3, unreadCalendars: [{ name: "Work", code: "failed", reason: "Musubi could not read it." }],
});
// A calendar of another account, or of another provider, vouches for nothing.
assert.deepEqual(caldavStillUnread(account!, [of("a2", "Work"), of("a1", "Work", "google")]), account);
assert.deepEqual(caldavStillUnread(account!, []), account);

// Calendars Musubi may not read, named by a connect that succeeded.
assert.equal(caldavNotAllowedTitle(account!), "Musubi may not read 1 calendar");
assert.equal(caldavNotAllowedTitle(two), "Musubi may not read 3 calendars");

// Each calendar on its own: only a failed read is a failure.
// Clients decide by the code, never by the sentence.
const notAllowedOnly = caldavConnectedAccount(body({ id: "a", readCalendars: 1, unreadCalendars: [{ name: "Team", code: "not_allowed", reason: "Any sentence" }] }))!;
assert.equal(caldavHasFailedCalendar(notAllowedOnly), false);
assert.equal(caldavHasFailedCalendar({ ...notAllowedOnly, unreadCalendars: [...notAllowedOnly.unreadCalendars, { name: "Work", code: "failed", reason: "Musubi could not read it." }] }), true);
// A failed calendar told with the sentence of one Musubi may not read is still failed.
assert.equal(caldavHasFailedCalendar(caldavConnectedAccount(body({ id: "a", readCalendars: 1,
  unreadCalendars: [{ name: "Team", code: "failed", reason: "Musubi is not allowed to read it." }] }))!), true);
// A code this client does not know, or none, counts as failed; the sentence is kept to show.
for (const code of ["quota", undefined, 3]) {
  const parsed = caldavConnectedAccount(body({ id: "a", readCalendars: 1, unreadCalendars: [{ name: "Team", code, reason: "Musubi is not allowed to read it." }] }))!;
  assert.deepEqual(parsed.unreadCalendars, [{ name: "Team", code: "unknown", reason: "Musubi is not allowed to read it." }]);
  assert.equal(caldavHasFailedCalendar(parsed), true);
}

// The codes a server sends for a calendar's answer are known, and failed.
for (const code of ["credentials", "timeout", "busy", "unavailable", "changed"]) {
  const parsed = caldavConnectedAccount(body({ id: "a", readCalendars: 1, unreadCalendars: [{ name: "Team", code, reason: "x" }] }))!;
  assert.equal(parsed.unreadCalendars[0]!.code, code);
  assert.equal(caldavHasFailedCalendar(parsed), true);
}

console.log("caldav connect: 41 checks passed");
