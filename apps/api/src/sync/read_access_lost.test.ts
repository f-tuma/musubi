import assert from "node:assert/strict";
import { SyncReadWorkChanged } from "@musubi/db";
import { ProviderAuthError } from "./errors";
import { CalendarReadAccessLost, emptyCalendarReadReport, initialSyncError, unreadCalendars } from "./read_access_lost";
import { SyncWorkDeferred } from "./sync_outcome";

const several = new CalendarReadAccessLost({ read: 0, lost: ["Work", "Home"] });
assert.equal(
  several.notice,
  "Musubi can no longer read the calendars “Work”, “Home”. Check the sharing settings at your calendar provider.",
);
assert.ok(!several.message.includes("Work"), "The logged message has no names");

assert.equal(initialSyncError("Not synced.", several), several);
assert.equal(
  initialSyncError("Not synced.", new SyncReadWorkChanged()).message,
  "Not synced. Please try again.",
);
assert.equal(
  initialSyncError("Not synced.", new Error("HTTP 500")).message,
  "Not synced. HTTP 500",
);

// Each failed calendar gets a fixed sentence. The error can carry the
// provider's answer or a URL with a user name; none of it is passed on.
const leaky = "Bad response <html>https://jane:secret@dav.example.com/ jane@example.com</html>";
const report = emptyCalendarReadReport();
report.lost.push("Shared");
report.failed.push(
  { name: "Work", error: new Error(leaky) },
  { name: "Home", error: new Error(`Collection query failed: 503 ${leaky}`) },
  { name: "Trips", error: new SyncReadWorkChanged() },
  { name: "Later", error: new SyncWorkDeferred(Date.now() + 60_000) },
  { name: "Auth", error: new ProviderAuthError("caldav", "resource_401", undefined, true) },
);
const unread = unreadCalendars(report);
assert.deepEqual(unread, [
  { name: "Shared", code: "not_allowed", reason: "Musubi is not allowed to read it." },
  { name: "Work", code: "failed", reason: "Musubi could not read it." },
  { name: "Home", code: "no_answer", reason: "The server did not answer. Try again later." },
  { name: "Trips", code: "changed", reason: "It changed while it was being read." },
  { name: "Later", code: "provider_wait", reason: "The server asked Musubi to wait. Try again later." },
  { name: "Auth", code: "credentials", reason: "The server did not accept the password for it." },
]);
for (const text of ["secret", "jane", "html", "example"])
  assert.ok(!JSON.stringify(unread).includes(text), `No ${text} in a reason`);
assert.deepEqual(unreadCalendars(emptyCalendarReadReport()), []);
console.log("read access lost: 9 checks passed");
