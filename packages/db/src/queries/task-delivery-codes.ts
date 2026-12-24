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
 * calendar cannot store it in any version. */
const UNRETRYABLE_BLOCK_CODES: readonly string[] = [...TASK_DELIVERY_STOP_CODES, "task-source-changed", "task-conditional-write-unsupported", "task-projection-unavailable"];
export function retryCannotEndTaskBlock(code: string | null) { return UNRETRYABLE_BLOCK_CODES.includes(code ?? ""); }
