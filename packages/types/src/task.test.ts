import assert from "node:assert/strict";
import {
  TaskContentPatchSchema, TaskCreateSchema, TaskDeleteRequestSchema,
  estimatedDurationOf, estimatedMinutes, TaskPatchRequestSchema, TaskReplaceRequestSchema, TaskMutationResponseSchema, TaskSchema, requireTaskRevision,
} from "./task";

assert.deepEqual(TaskContentPatchSchema.parse({ title: "Changed" }), { title: "Changed" });
assert.deepEqual(TaskContentPatchSchema.parse({ description: null, due: null }), { description: null, due: null });
for (const field of ["calendarID", "calendarIDs", "originCalendarID", "creatorID", "revision", "sequence", "capabilities"])
  assert.equal(TaskContentPatchSchema.safeParse({ [field]: "injected" }).success, false);
for (const expectedRevision of [undefined, 0, -1, 1.5]) {
  assert.equal(TaskPatchRequestSchema.safeParse({ patch: { status: "completed" }, expectedRevision }).success, false);
  assert.equal(TaskDeleteRequestSchema.safeParse({ expectedRevision }).success, false);
}
assert.equal(TaskPatchRequestSchema.parse({ patch: { status: "completed" }, expectedRevision: 2 }).expectedRevision, 2);
assert.throws(() => requireTaskRevision({}));
assert.equal(requireTaskRevision({ revision: 3 }), 3);
const created = TaskCreateSchema.parse({ id: "task", calendarID: "home", title: "Task", revision: 90, calendarIDs: ["other"], capabilities: { edit: true } });
assert.equal("revision" in created, false);
assert.equal("calendarIDs" in created, false);
assert.equal("capabilities" in created, false);
const legacy = TaskSchema.parse({ ...created, creatorID: "owner" });
assert.equal(legacy.revision, undefined);
assert.equal(TaskReplaceRequestSchema.safeParse(created).success, false);
assert.equal(TaskReplaceRequestSchema.safeParse({ ...created, expectedRevision: 1 }).success, true);
assert.equal(TaskMutationResponseSchema.safeParse({ task: legacy, localCommitted: true }).success, false,
  "a committed receipt must carry an authoritative task revision");
assert.equal(TaskMutationResponseSchema.safeParse({ task: { ...legacy, revision: 1 }, localCommitted: true }).success, true);
assert.equal(TaskMutationResponseSchema.safeParse({ task: null, localCommitted: true }).success, true,
  "postcommit access loss remains success without leaking task content");
for (const [value, minutes, saved] of [["PT45M", 45, "PT45M"], ["PT90M", 90, "PT1H30M"], ["PT2H", 120, "PT2H"], ["PT0H5M", 5, "PT5M"]] as const) {
  assert.equal(estimatedMinutes(value), minutes);
  assert.equal(estimatedDurationOf(minutes), saved);
  assert.equal(TaskContentPatchSchema.parse({ estimatedDuration: value }).estimatedDuration, saved, "equal lengths are saved as equal text");
}
for (const value of ["", "45", "PT", "PT0M", "PT1M30S", "P1D", "-PT5M", `PT${"9".repeat(400)}H`]) {
  assert.equal(TaskContentPatchSchema.safeParse({ estimatedDuration: value }).success, false, value);
  assert.equal(estimatedMinutes(value), null, value);
}
assert.equal(TaskContentPatchSchema.parse({ estimatedDuration: null }).estimatedDuration, null);
assert.equal("estimatedDuration" in TaskCreateSchema.parse({ id: "task", calendarID: "home", title: "Task" }), false, "an older client says nothing about it");
assert.equal(estimatedDurationOf(null), null);
console.log("task revision and patch contracts ok");
