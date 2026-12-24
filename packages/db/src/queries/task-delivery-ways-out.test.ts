import assert from "node:assert/strict";
import { taskDeliveryCanApply, taskDeliveryCanDiscard, taskDeliveryCanRetry } from "@musubi/calendar";
import { blocksTaskWrite, TASK_DELIVERY_DEFERRED_CODE, TASK_DELIVERY_STOP_CODES, TASK_OUTBOX_ERROR_CODES, TASK_OUTBOX_SETTLED_CODES, TASK_WRITE_FAILURE_CODES,
  taskWriteFailureStatus, type TaskOutboxErrorCode } from "./task-delivery-codes";
import { discardableTaskChange, discardsWithoutRead } from "./task-discard";
import { taskDeliveryRetryAllowed, toTaskDeliveryTarget, type TaskDeliveryRow } from "./task-delivery-status";
import { SCHEDULABLE_TASK_OUTBOX_STATUSES, type TaskOutboxRow } from "./task-outbox";

// Every state a task delivery can stop in, generated from the codes its
// writers may record and the state each writer gives a code, must end: by
// itself, or by an action the delivery status offers the person and the
// server accepts. A new code, or a predicate change that strands a state,
// fails here.
type Status = TaskOutboxRow["status"];
const states: [Status, TaskOutboxErrorCode | null, boolean][] = [["completed", null, false], ["not-needed", null, false], ["pending", null, false], ["attempting", null, true]];
for (const code of TASK_WRITE_FAILURE_CODES) {
  // task_delivery and the shared Google deliveries.
  for (const uncertain of [false, true]) for (const definite of [false, true]) states.push([taskWriteFailureStatus(code, uncertain, definite), code, uncertain]);
  // A stop decided before the write or at its acknowledgement keeps the
  // attempt's uncertainty (`uncertain: row.reconciling`, `settle`).
  if (blocksTaskWrite(code)) states.push(["blocked", code, true]);
  if (code === "task-provider-conflict") states.push(["conflict", code, true]);
}
for (const code of TASK_DELIVERY_STOP_CODES) for (const uncertain of [false, true]) states.push(["blocked", code, uncertain]);
states.push(["cancelled", "destination-disconnected", false], ["retry", TASK_DELIVERY_DEFERRED_CODE, false], ["unconfirmed", TASK_DELIVERY_DEFERRED_CODE, true]);
for (const code of TASK_OUTBOX_SETTLED_CODES) states.push(["not-needed", code, false], ["cancelled", code, false]);
assert.deepEqual(TASK_OUTBOX_ERROR_CODES.filter(code => !states.some(state => state[1] === code)), [], "every recorded code is generated");

const settled: readonly Status[] = ["completed", "not-needed", "cancelled"], automatic: readonly Status[] = SCHEDULABLE_TASK_OUTBOX_STATUSES;
const stranded: string[] = [];
let checked = 0;
for (const [status, errorCode, uncertain] of states) for (const action of ["create", "update", "delete"] as const)
  for (const provider of ["caldav", "google", "microsoft"]) for (const secondary of [false, true])
  // A refusal for unseen dates stores the dates; a row from before the record has none.
  for (const unseenDates of errorCode === "task-unseen-dates" ? ["RDATE;VALUE=DATE:20261025", null] : [null]) {
    const row: TaskDeliveryRow = { targetID: "target", operationId: "00000000-0000-4000-8000-000000000001", calendarId: "calendar", calendarName: "Tasks", provider, action, status,
      revision: 2, owned: true, updatedAt: new Date(0), errorCode, uncertain, secondary, patchKeys: ["title"], editedKeys: ["title"], unseenDates };
    checked++;
    if (settled.includes(status) || automatic.includes(status)) continue;
    const target = toTaskDeliveryTarget(row, row), server = { ...row, remoteSnapshot: null };
    // What the server does with each action the dialog offers.
    const retry = (taskDeliveryCanRetry(target) || taskDeliveryCanApply(target)) && taskDeliveryRetryAllowed(server);
    const discard = taskDeliveryCanDiscard(target) && (target.discardUnconfirmed ? discardsWithoutRead(row) : action !== "create" && discardableTaskChange(row));
    const createChoice = target.createUnconfirmed !== undefined;
    // An edit replaces a refused or settled conflicting change that never
    // wrote, at a linked calendar, and a refused CREATE at the home
    // (`replaceableRefusedTaskOutbox`); the dialog names the refusal.
    const replaced = !uncertain && (target.reason === "linked-recurrence-unsupported" || target.reason === "recurrence-unsupported" && action === "create"
      || secondary && status === "conflict" && errorCode === "task-provider-conflict");
    if (!retry && !discard && !createChoice && !replaced) stranded.push([status, errorCode, uncertain ? "uncertain" : "settled", action, provider, secondary ? "linked" : "home", unseenDates ? "dates" : ""].join(" ").trim());
  }
assert.deepEqual(stranded, [], `delivery states without a way out:\n${stranded.join("\n")}`);
console.log(`ok ${checked} delivery states end`);
