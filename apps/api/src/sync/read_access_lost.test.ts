import assert from "node:assert/strict";
import { SyncReadWorkChanged } from "@musubi/db";
import { DavReadResponseError } from "./caldav_properties";
import { ProviderEventWriteError } from "./event_write";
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
  // A status only in a message is not read from it.
  { name: "Text", error: new Error(`Collection query failed: 503 ${leaky}`) },
  { name: "Home", error: new ProviderEventWriteError("provider-write-failed", "not-written", 503) },
  { name: "Trips", error: new SyncReadWorkChanged() },
  { name: "Later", error: new SyncWorkDeferred(Date.now() + 60_000) },
  { name: "Auth", error: new DavReadResponseError("http-status", { readKind: "listing", httpStatus: 401 }) },
  { name: "Slow", error: new ProviderEventWriteError("provider-write-failed", "not-written", 408) },
  { name: "Busy", error: new ProviderEventWriteError("provider-write-failed", "not-written", 429) },
  { name: "Dropped", error: Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }) }) },
  { name: "Timed out", error: Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("timeout"), { code: "UND_ERR_HEADERS_TIMEOUT" }) }) },
);
const unread = unreadCalendars(report);
assert.deepEqual(unread, [
  { name: "Shared", code: "not_allowed", reason: "Musubi is not allowed to read it." },
  { name: "Work", code: "failed", reason: "Musubi could not read it." },
  { name: "Text", code: "failed", reason: "Musubi could not read it." },
  { name: "Home", code: "unavailable", reason: "The server is unavailable. Try again later." },
  { name: "Trips", code: "changed", reason: "It changed while it was being read." },
  { name: "Later", code: "busy", reason: "The server asked Musubi to wait. Try again later." },
  { name: "Auth", code: "credentials", reason: "The server did not accept the password for it." },
  { name: "Slow", code: "timeout", reason: "The server did not answer in time. Try again later." },
  { name: "Busy", code: "busy", reason: "The server asked Musubi to wait. Try again later." },
  { name: "Dropped", code: "unavailable", reason: "The server is unavailable. Try again later." },
  { name: "Timed out", code: "timeout", reason: "The server did not answer in time. Try again later." },
]);
for (const text of ["secret", "jane", "html", "example"])
  assert.ok(!JSON.stringify(unread).includes(text), `No ${text} in a reason`);
assert.deepEqual(unreadCalendars(emptyCalendarReadReport()), []);
// A calendar's own name is shown as it is, also one that is an address.
const ownNames = emptyCalendarReadReport();
ownNames.passedOver.push("team@calendar.test");
ownNames.failed.push({ name: "https://calendar.test/team", error: new Error("x") });
assert.deepEqual(unreadCalendars(ownNames).map((calendar) => calendar.name), ["team@calendar.test", "https://calendar.test/team"]);
console.log("read access lost: 10 checks passed");
