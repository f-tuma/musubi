import assert from "node:assert/strict";
import { CalendarSchema, TaskSchema, calendarSupportsTaskLinks } from "@musubi/types";
import { calendarTakesTasks, taskCalendarEditable, taskCapabilities, taskSharingTargets } from "./task-sharing";
const home = CalendarSchema.parse({ id: "home", creatorID: "owner", name: "Home", color: "#B3A48A", members: [], role: "owner" });
const ms = { ...home, id: "ms", provider: "microsoft", supportsTasks: true };
const google = { ...home, id: "google", provider: "google", supportsTasks: true };
const caldav = { ...home, id: "caldav", provider: "caldav", supportsTasks: true };
// What both clients keep of a calendar that lives on another Musubi server.
const federated = { ...home, id: "federated", provider: "musubi", supportsTasks: true };
const viewer = { ...home, id: "viewer", role: "viewer" };
const unsupported = { ...google, id: "disabled-link", supportsTaskLinks: false };
const task = TaskSchema.parse({ id: "task", creatorID: "owner", calendarID: home.id, originCalendarID: home.id, calendarIDs: [home.id], revision: 1, title: "Shared task" });
assert.equal(calendarSupportsTaskLinks(ms), false);
assert.equal(calendarSupportsTaskLinks({ ...ms, supportsTaskLinks: true }), false, "A stale capability cannot enable an unverified Microsoft writer");
assert.equal(calendarSupportsTaskLinks({ ...home, provider: "unknown", supportsTaskLinks: true }), false);
assert.equal(calendarSupportsTaskLinks({ ...home, supportsTasks: false }), false);
assert.deepEqual(taskSharingTargets(task, [home, ms, google, caldav, viewer, unsupported], "link").map(c => c.id), [google.id, caldav.id]);
assert.deepEqual(taskSharingTargets(task, [home, ms, google, viewer, unsupported], "fork").map(c => c.id), [home.id, ms.id, google.id, unsupported.id]);
assert.deepEqual(taskSharingTargets({ ...task, recurrence: "FREQ=DAILY" }, [home, ms, google, caldav], "fork").map(c => c.id), [home.id]);
assert.deepEqual([home, ms, google, caldav, viewer, federated, { ...google, supportsTasks: false }, { ...google, supportsTasks: undefined }].map(calendarTakesTasks),
  [true, true, true, true, true, false, false, false]);
assert.deepEqual([home, { ...home, role: "editor" }, viewer, { ...home, role: null }, federated].map(taskCalendarEditable), [true, true, false, false, false]);
for (const action of ["link", "fork"] as const) assert.deepEqual(taskSharingTargets(task, [federated], action), [], `A task never goes to another server by ${action}`);
assert.equal(taskCapabilities({ ...task, calendarID: federated.id, originCalendarID: federated.id, calendarIDs: [federated.id] }, [federated]).edit, false);
console.log("Task links require maintainable destinations; independent copies and recurrence bounds stay distinct: OK");
