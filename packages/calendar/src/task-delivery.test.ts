import assert from "node:assert/strict";
import { TaskDeliveryTargetSchema } from "@musubi/types";
import { taskDeliveryDiscardDetail } from "./task-delivery";

const target = TaskDeliveryTargetSchema.parse({ operationId: "00000000-0000-4000-8000-000000000001", calendarId: "linked", calendarName: "Shared", provider: "google",
  action: "delete", status: "conflict", revision: 2, owned: true, issue: "conflict", updatedAt: new Date(0), actions: ["drop"] });
// A removal that certainly was not made, whether the calendar holds another
// version or the change before it did not end as expected: the copy stays.
assert.equal(taskDeliveryDiscardDetail(target), "Not removed, so the task stays in the calendar. Discard stops the removal");
// One that may have been made says nothing about the copy.
assert.equal(taskDeliveryDiscardDetail({ ...target, issue: "unconfirmed" }), "Discard stops sending this change. The next sync decides what the task shows");
assert.equal(taskDeliveryDiscardDetail({ ...target, action: "update" }), "Discard stops sending this change. The next sync decides what the task shows");
assert.equal(taskDeliveryDiscardDetail({ ...target, status: "blocked", issue: null }), "Discard stops sending this change. The next sync decides what the task shows");
assert.equal(taskDeliveryDiscardDetail({ ...target, actions: ["discard"] }), "Discard brings the task back as the calendar has it");
console.log("ok task delivery discard details");
