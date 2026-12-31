import assert from "node:assert/strict";
import { CalendarSchema, EventSchema, TaskSchema } from "@musubi/types";
import { eventCalendarOffered, eventEditable, eventRemovable, eventRemovedWhole } from "./event-access";
import { eventAccessRowName, eventAccessRows } from "./event-access.fixture";
import { calendarTasks } from "./task-calendar";

const base = CalendarSchema.parse({ id: "here", creatorID: "other", name: "Here", color: "#B3A48A", members: [], role: "owner" });
const event = EventSchema.parse({ id: "event", creatorID: "other", title: "Event", color: "#B3A48A", start: new Date("2026-01-01T10:00:00Z"), end: new Date("2026-01-01T11:00:00Z"), isAllDay: false, organizer: "", isCanceled: false, calendars: ["here"], originCalendarID: "here" });
const homes = { here: "here", none: null, elsewhere: "elsewhere" } as const;

for (const row of eventAccessRows) {
  const name = eventAccessRowName(row);
  const calendars = [{ ...base, role: row.role, provider: row.account?.provider ?? null }];
  for (const home of ["here", "none", "elsewhere"] as const)
    assert.equal(eventEditable({ ...event, originCalendarID: homes[home] }, calendars, "me"), row.client.edit[home], `${name}, home ${home}`);
  assert.equal(eventEditable({ ...event, originCalendarID: null, creatorID: "me" }, calendars, "me"), row.client.editOwnWithoutHome, `${name}, own event without a home`);
  assert.equal(eventRemovable(event, calendars), row.client.remove, `${name}, remove`);
  assert.equal(eventCalendarOffered(calendars[0]!), row.client.remove, `${name}, offered for a new event`);
  if (!row.differs) assert.deepEqual(row.client, row.server, `${name} differs from the server without a reason`);
}
assert.deepEqual(eventAccessRows.filter(row => row.differs).map(row => [row.role, row.account?.owner, row.account?.connected]), Array(3).fill(["viewer", "me", true]), "Only the person's own read-only mirror differs, once for each provider");

assert.equal(eventEditable({ ...event, originCalendarID: null, creatorID: "me" }, [], undefined), false, "Nobody signed in owns no event");
assert.equal(eventCalendarOffered({ ...base, supportsEvents: false }), false, "A task list takes no events");
const readable = { ...base, id: "readable", role: "viewer" as const };
assert.equal(eventRemovedWhole({ ...event, calendars: ["here", "readable"] }, [base, readable]), false);
assert.equal(eventRemovedWhole(event, [base, readable]), true);
// A person receives only the calendars they are in, so the list can be shorter than the event's own.
for (const originCalendarID of ["elsewhere", null, undefined])
  assert.equal(eventRemovedWhole({ ...event, originCalendarID }, [base, readable]), false, `Home ${originCalendarID}: it may live on where this person cannot see`);
assert.equal(eventRemovedWhole({ ...event, originCalendarID: "readable" }, [base, { ...readable, role: "owner" }]), false, "A home the event is not in decides nothing");
const mixed = { ...event, calendars: ["readable", "here"] };
for (const calendars of [[readable, base], [base, readable]])
  assert.equal(eventRemovable(mixed, calendars), true, "One editable calendar is enough to remove an event");
assert.equal(eventRemovable(mixed, [readable, { ...base, role: "viewer" }]), false, "Readable calendars alone are not");
const task = TaskSchema.parse({ id: "task", creatorID: "me", calendarID: "here", title: "Task", due: new Date("2026-01-01T10:00:00Z") });
const [shown] = calendarTasks([task], [base]);
assert.ok(shown);
assert.equal(eventEditable(shown, [base], "me"), false, "A task shown in the calendar is not an event");
assert.equal(eventRemovable(shown, [base]), false);
console.log(`Event access equals the server in ${eventAccessRows.length} rows but the named one: OK`);
