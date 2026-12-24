import assert from "node:assert/strict";
import { TaskDeliveryTargetSchema } from "@musubi/types";
import { taskDeliveryDiscardDetail } from "./task-delivery";

const target = TaskDeliveryTargetSchema.parse({ operationId: "00000000-0000-4000-8000-000000000001", calendarId: "linked", calendarName: "Shared", provider: "google",
  action: "delete", status: "conflict", revision: 2, owned: true, issue: "conflict", updatedAt: new Date(0), actions: ["drop"] });
// A removal refused because the task changed in the calendar: the copy stays there.
assert.equal(taskDeliveryDiscardDetail(target), "Changed in the calendar, so the task stays there. Discard stops the removal");
assert.equal(taskDeliveryDiscardDetail({ ...target, action: "update" }), "Discard stops sending this change. The next sync decides what the task shows");
assert.equal(taskDeliveryDiscardDetail({ ...target, status: "blocked", issue: null }), "Discard stops sending this change. The next sync decides what the task shows");
assert.equal(taskDeliveryDiscardDetail({ ...target, actions: ["discard"] }), "Discard brings the task back as the calendar has it");
console.log("ok task delivery discard details");
