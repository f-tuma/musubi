import assert from "node:assert/strict";
import { SyncReadWorkChanged } from "@musubi/db";
import { CalendarReadAccessLost, initialSyncError } from "./read_access_lost";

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
console.log("read access lost: 5 checks passed");
