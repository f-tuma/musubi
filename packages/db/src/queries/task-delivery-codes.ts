import { SYNC_OPERATION_BLOCK_CODES } from "@musubi/types";

/** Why a provider write of a task failed. */
export const TASK_WRITE_FAILURE_CODES = ["task-provider-conflict", "task-version-unavailable", "task-write-failed", "task-conditional-write-unsupported",
  "task-recurrence-projection-unsupported", "task-source-read-only", "task-create-unconfirmed", "task-projection-unavailable", "task-source-changed", "task-unseen-dates"] as const;
export type TaskWriteFailureCode = (typeof TASK_WRITE_FAILURE_CODES)[number];
export function isTaskWriteFailureCode(value: string): value is TaskWriteFailureCode { return (TASK_WRITE_FAILURE_CODES as readonly string[]).includes(value); }
/** Failed writes that are not sent again by themselves: sending the same
 * change cannot fix them, or (unseen dates) only the person's Apply can. */
const BLOCKING_WRITE_CODES: readonly TaskWriteFailureCode[] = ["task-source-read-only", "task-conditional-write-unsupported", "task-recurrence-projection-unsupported",
  "task-projection-unavailable", "task-source-changed", "task-unseen-dates"];
export function blocksTaskWrite(code: TaskWriteFailureCode) { return BLOCKING_WRITE_CODES.includes(code); }
/** A failed write's state. `uncertain`: it may have landed. `definite`: the
 * calendar refused it, so it is not sent again by itself. */
export function taskWriteFailureStatus(code: TaskWriteFailureCode, uncertain: boolean, definite: boolean) {
  return uncertain ? "unconfirmed" as const : code === "task-provider-conflict" ? "conflict" as const
    : blocksTaskWrite(code) ? "blocked" as const : definite ? "not-written" as const : "retry" as const;
}

/** A delivery stopped before or instead of a write, `blocked`: its stored
 * operation cannot be read, the calendar access it was captured under changed
 * (`delivery-source-changed` before an attempt, `operation-source-changed` at
 * its acknowledgement; `task-source-changed` for an unpinned change), or its
 * calendar was disconnected (then `cancelled` when it was never sent). */
export const TASK_DELIVERY_STOP_CODES = [...SYNC_OPERATION_BLOCK_CODES, "delivery-source-changed", "operation-source-changed", "destination-disconnected"] as const;
/** Stops for want of a working sign-in: the next sign-in of the account sends
 * the change again by itself (`resumeOutboxAfterSignIn`). */
export const TASK_SIGN_IN_STOP_CODES = ["delivery-source-changed", "operation-source-changed", "task-source-read-only"] as const;
export function stoppedTaskForSignIn(code: string | null) { return (TASK_SIGN_IN_STOP_CODES as readonly (string | null)[]).includes(code); }
/** The provider budget held the write back; it runs again by itself. */
export const TASK_DELIVERY_DEFERRED_CODE = "provider-budget-deferred";
/** Why a change ended without being written. */
export const TASK_OUTBOX_SETTLED_CODES = ["superseded-by-revision", "superseded-source-generation", "superseded-admission-generation", "copy-removed",
  "conflict-discarded", "recurrence-discarded", "unconfirmed-discarded", "unconfirmed-create-removed", "unconfirmed-create-resent"] as const;
/** Every code a task delivery records. */
export const TASK_OUTBOX_ERROR_CODES = [...TASK_WRITE_FAILURE_CODES, ...TASK_DELIVERY_STOP_CODES, TASK_DELIVERY_DEFERRED_CODE, ...TASK_OUTBOX_SETTLED_CODES] as const;
export type TaskOutboxErrorCode = (typeof TASK_OUTBOX_ERROR_CODES)[number];

/** Blocked codes the person cannot end by sending the change again: its
 * access or calendar is gone, its stored operation cannot be read, or the
 * calendar cannot store it in any version, or (unseen dates) it is applied
 * with the dates recorded instead. */
const UNRETRYABLE_BLOCK_CODES: readonly string[] = [...TASK_DELIVERY_STOP_CODES, "task-source-changed", "task-conditional-write-unsupported", "task-projection-unavailable", "task-unseen-dates"];
export function retryCannotEndTaskBlock(code: string | null) { return UNRETRYABLE_BLOCK_CODES.includes(code ?? ""); }

type TaskOutboxStatus = "pending" | "attempting" | "completed" | "not-needed" | "conflict" | "not-written" | "unconfirmed" | "retry" | "blocked" | "cancelled";
/** A state a task delivery row is stored in. */
export type TaskDeliveryRecordedState = { status: TaskOutboxStatus; errorCode: TaskOutboxErrorCode | null; uncertain: boolean };
/** Every state a writer stores, built from the writers' own rules: a new
 * code, or a writer rule that gives a code another state, changes it. */
export const TASK_DELIVERY_RECORDED_STATES: readonly TaskDeliveryRecordedState[] = (() => {
  const states: TaskDeliveryRecordedState[] = [];
  const add = (status: TaskOutboxStatus, errorCode: TaskOutboxErrorCode | null, uncertain: boolean) => {
    if (!states.some(state => state.status === status && state.errorCode === errorCode && state.uncertain === uncertain)) states.push({ status, errorCode, uncertain });
  };
  add("pending", null, false); add("attempting", null, false); add("attempting", null, true); add("completed", null, false); add("not-needed", null, false);
  for (const code of TASK_WRITE_FAILURE_CODES) {
    // task_delivery and the shared Google deliveries.
    for (const uncertain of [false, true]) for (const definite of [false, true]) add(taskWriteFailureStatus(code, uncertain, definite), code, uncertain);
    // A stop decided before the write or at its acknowledgement keeps the
    // attempt's uncertainty (`uncertain: row.reconciling`, `settle`).
    if (blocksTaskWrite(code)) add("blocked", code, true);
    if (code === "task-provider-conflict") add("conflict", code, true);
  }
  // A disconnect keeps the uncertainty of a change being sent (`removeCalendarTasksInTransaction`).
  for (const code of TASK_DELIVERY_STOP_CODES) for (const uncertain of [false, true]) add("blocked", code, uncertain);
  // A new sign-in queues what stopped for want of one and may have been written.
  for (const code of TASK_SIGN_IN_STOP_CODES) add("unconfirmed", code, true);
  add("retry", TASK_DELIVERY_DEFERRED_CODE, false); add("unconfirmed", TASK_DELIVERY_DEFERRED_CODE, true);
  for (const code of TASK_OUTBOX_SETTLED_CODES) { add("not-needed", code, false); add("cancelled", code, false); }
  // The person's Retry or a new sign-in queues a certain stop again and
  // keeps its code (`requestTaskDeliveryRetry`, `resumeOutboxAfterSignIn`); claiming a queued row keeps its code and
  // marks the attempt uncertain (`claimTaskOutbox`, over SCHEDULABLE_TASK_OUTBOX_STATUSES).
  for (const state of [...states]) if (!state.uncertain && (state.status === "not-written" || state.status === "blocked")) add("retry", state.errorCode, false);
  for (const state of [...states]) if (["pending", "retry", "unconfirmed", "attempting"].includes(state.status)) add("attempting", state.errorCode, true);
  return states;
})();
export function taskDeliveryStateRecorded(state: TaskDeliveryRecordedState) {
  return TASK_DELIVERY_RECORDED_STATES.some(known => known.status === state.status && known.errorCode === state.errorCode && known.uncertain === state.uncertain);
}
const SETTLED_STATUSES: readonly TaskOutboxStatus[] = ["completed", "not-needed", "cancelled"];
/** The status and code a writer stores. A row left open must be in a state
 * of TASK_DELIVERY_RECORDED_STATES with each certainty it may have
 * (`uncertain`, or both when the database keeps the row's own); otherwise
 * this throws and nothing is stored. Every writer that can leave a row open
 * goes through it (the insert, the claim, the finish, a retry, a blocked
 * read and a disconnect), so the list, and every test taken over it, holds
 * each open state a writer stores. Writers that only settle a row (cancelled
 * or not-needed) store their code directly: a settled row ends whatever its
 * code. A new writer of an open state must use this. */
export function recordedTaskState<S extends TaskOutboxStatus>(status: S, errorCode: TaskOutboxErrorCode | null, uncertain: boolean | readonly [false, true]) {
  if (!SETTLED_STATUSES.includes(status)) for (const certainty of typeof uncertain === "boolean" ? [uncertain] : uncertain)
    if (!taskDeliveryStateRecorded({ status, errorCode, uncertain: certainty }))
      throw new Error(`No task delivery action ends ${status} ${errorCode ?? "without a code"} ${certainty ? "uncertain" : "certain"}; the state is not stored.`);
  return { status, errorCode };
}
