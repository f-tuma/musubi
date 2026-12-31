import { TaskSchema, type TaskUpdate } from "@musubi/types";
import { expect, it } from "vitest";
import { agreeOn, changedFields, contentPatch, taskCreation, withFields } from "@musubi/calendar/task-fields";

const task = TaskSchema.parse({
  calendarID: "home", creatorID: "user", due: "2026-09-14T09:00:00Z", id: "task", percentComplete: 50, recurrence: "FREQ=WEEKLY",
  revision: 1, status: "in-process", title: "Review",
});
const edited = (change: Partial<TaskUpdate>): TaskUpdate => ({ ...task, ...change });

it("names only what the person changed", () => {
  expect(changedFields(task, edited({}))).toEqual({});
  expect(changedFields(task, edited({ title: "Weekly review" }))).toEqual({ title: "Weekly review" });
  // A field that was left out and an empty one are the same.
  expect(changedFields(task, edited({ description: null, url: undefined }))).toEqual({});
});

it("changes a length on its own, and only where it is shown", () => {
  const long = { ...task, estimatedDuration: "PT45M" };
  const draft = edited({ start: new Date("2026-09-14T08:00:00Z") });
  delete draft.estimatedDuration;
  expect(Object.keys(changedFields(long, draft))).toEqual(["time"]);
  const shorter = changedFields(long, { ...draft, start: long.start, estimatedDuration: "PT30M" });
  expect(shorter).toEqual({ estimatedDuration: "PT30M" });
  expect(contentPatch(shorter)).toEqual({ estimatedDuration: "PT30M" });
  expect(changedFields(long, { ...long, estimatedDuration: null })).toEqual({ estimatedDuration: null });
});

it("keeps together what decides about each other", () => {
  const completedAt = new Date("2026-09-10T08:00:00Z");
  const done = changedFields(task, edited({ completedAt, percentComplete: 100, status: "completed" }));
  expect(done).toEqual({ progress: { completedAt: completedAt.toISOString(), percentComplete: 100, status: "completed" } });
  expect(contentPatch(done)).toEqual({ completedAt, percentComplete: 100, status: "completed" });

  const due = new Date("2026-09-15T09:00:00Z");
  const later = changedFields(task, edited({ due }));
  expect(contentPatch(later)).toEqual({ due, isAllDay: false, recurrence: "FREQ=WEEKLY", start: null });
  expect(withFields(task, later)).toMatchObject({ due, percentComplete: 50, title: "Review" });
});

it("starts a reopened task again, as the server does", () => {
  const done = { ...task, completedAt: new Date("2026-09-10T08:00:00Z"), percentComplete: 100, status: "completed" as const };
  expect(changedFields(done, { ...done, completedAt: null, status: "in-process" }).progress)
    .toEqual({ completedAt: null, percentComplete: 0, status: "in-process" });
});

it("compares two copies only where something was changed", () => {
  const newer = { ...task, description: "Agenda", revision: 2 };
  expect(agreeOn(task, newer, { title: "Weekly review" })).toBe(true);
  expect(agreeOn(task, newer, { description: "Mine" })).toBe(false);
});

it("creates in the home calendar", () => {
  expect(taskCreation({ ...task, calendarID: "shown-here", calendarIDs: ["home", "shown-here"], originCalendarID: "home" })).toMatchObject({ calendarID: "home", id: "task" });
});
