import { expect, it, vi } from "vitest";
import { calendarTasks, expandRecurringEvents } from "@musubi/calendar";
import { CalendarSchema, EventSchema, TaskSchema } from "@musubi/types";

vi.mock("@expo/vector-icons", () => ({ Feather: () => null }));
vi.mock("@/constants/theme", () => ({ colors: {} }));
vi.mock("@/services/eventChanges", () => ({ eventChanges: {} }));
vi.mock("@/services/taskChanges", () => ({ taskChanges: {} }));
const { changedId } = await import("./WaitingMark");

const calendar = "00000000-0000-4000-8000-000000000001";
const event = EventSchema.parse({
  calendars: [calendar], color: "#7A8BA3", creatorID: "me", description: null, end: "2026-09-01T10:00:00Z", id: "00000000-0000-4000-8000-000000000002",
  isAllDay: false, isCanceled: false, location: null, organizer: "me", originCalendarID: calendar, recurrence: null, start: "2026-09-01T09:00:00Z", title: "Event", url: null,
});
const task = { calendarID: calendar, creatorID: "me", id: "00000000-0000-4000-8000-000000000003", title: "Task" };

it("names an event and a task as they are, whether or not the task has a start", () => {
  expect(changedId(event)).toBe(event.id);
  for (const start of [undefined, null, "2026-09-01T09:00:00Z"]) expect(changedId(TaskSchema.parse({ ...task, start }))).toBe(task.id);
});

it("names the series of an occurrence and the task of a deadline", () => {
  const series = { ...event, recurrence: "RRULE:FREQ=DAILY;COUNT=3" };
  const occurrences = expandRecurringEvents([series], new Date("2026-09-01"), new Date("2026-09-05"));
  expect(occurrences.map(changedId)).toEqual([event.id, event.id, event.id]);
  expect(new Set(occurrences.map(({ id }) => id)).size).toBe(3);
  const home = CalendarSchema.parse({ color: "red", creatorID: "me", id: calendar, members: [], name: "Home", role: "owner" });
  const due = TaskSchema.parse({ ...task, due: "2026-09-01T09:00:00Z", start: "2026-09-01T08:00:00Z" });
  expect(calendarTasks([due], [home]).map(changedId)).toEqual([task.id, task.id]);
});
