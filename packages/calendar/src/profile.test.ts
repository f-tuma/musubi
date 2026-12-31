import assert from "node:assert/strict";
import { defaultPageConfig, EventCreateRequestSchema, eventCreateRequest, EventSchema } from "@musubi/types";
import { ALL_CALENDARS, calendarIdsForVisibility, eventItemType, pageItemTypes, showOnlyCalendars, toggleCalendarVisibility, visibilityEquals } from "./profile";

const calendars = [{ id: "home" }, { id: "work" }];
const added = [...calendars, { id: "new" }];

const withoutWork = toggleCalendarVisibility(ALL_CALENDARS, "work", calendars);
assert.deepEqual(withoutWork, { hiddenCalendarIds: ["work"], mode: "all" });
assert.deepEqual(calendarIdsForVisibility(withoutWork, added), ["home", "new"], "A profile of all calendars takes in a new one");
assert.ok(visibilityEquals(toggleCalendarVisibility(withoutWork, "work", calendars), ALL_CALENDARS), "Turned back on is not a change");

const chosen = { calendarIds: ["work", "gone"], mode: "include" as const };
assert.deepEqual(calendarIdsForVisibility(chosen, added), ["work"], "A chosen set keeps new and lost calendars out");
assert.deepEqual(showOnlyCalendars(chosen, new Set(["home"]), added), { calendarIds: ["home"], mode: "include" });

assert.deepEqual(pageItemTypes([]), ["events", "tasks", "meetings"], "A profile from before the filter shows everything");
assert.deepEqual(pageItemTypes([...defaultPageConfig("month").filters, { type: "item-types", value: [] }]), [], "An empty choice stays empty");

const event = EventSchema.parse({ id: "event", creatorID: "me", title: "Event", color: "#B3A48A", start: new Date("2026-01-01T10:00:00Z"), end: new Date("2026-01-01T11:00:00Z"), isAllDay: false, organizer: "", isCanceled: false, calendars: ["home"], originCalendarID: "home" });
assert.equal(eventItemType(event), "events");
assert.equal(eventItemType({ ...event, hasAttendees: true }), "meetings");
assert.equal(eventItemType({ ...event, isMeeting: true }), "meetings");
assert.ok(!("isMeeting" in eventCreateRequest({ ...event, isMeeting: true })), "What it counts as is never written");
assert.equal(EventCreateRequestSchema.safeParse({ ...eventCreateRequest(event), isMeeting: true }).success, false);
