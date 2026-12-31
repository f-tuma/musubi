import { DavReadResponseError } from "./caldav_properties";
import { isTransientSyncError } from "./errors";
import { ReadAttemptInterrupted } from "./read_attempt";

/** A read that fails this long without one success is no passing failure. */
export const LASTING_READ_FAILURE_MS = 15 * 60_000;
const MAX_FAILING_READS = 2000;

type FailingRead = { sinceMs: number; reported: boolean };
// Process-local: a restart starts the measure again, it never hides a failure for good.
const failingReads = new Map<string, FailingRead>();
const lastingFailures = new WeakSet<object>();
const reportedFailures = new WeakSet<object>();

/** The server says that nothing is at the address it was asked for. */
export function isMissingAddress(error: unknown): boolean {
  return error instanceof DavReadResponseError && error.cause.reason === "http-status" &&
    (error.cause.httpStatus === 404 || error.cause.httpStatus === 410);
}

/** An answer that a server gives for a while and then takes back: an address it
 * just served is missing, or it stops answering. The next read decides. It is
 * not a transient error for its other readers: the read has failed. */
export function isPassingReadFailure(error: unknown): boolean {
  if (error instanceof ReadAttemptInterrupted) return error.reason === "idle";
  return isMissingAddress(error);
}

/** Called for every failed read, before anything reports its error. */
export function noteReadFailure(workID: string, error: unknown, nowMs = Date.now()) {
  if (!isPassingReadFailure(error)) return;
  const failing = failingReads.get(workID) ?? { sinceMs: nowMs, reported: false };
  failingReads.delete(workID); failingReads.set(workID, failing);
  while (failingReads.size > MAX_FAILING_READS) failingReads.delete(failingReads.keys().next().value!);
  if (failing.reported || nowMs - failing.sinceMs < LASTING_READ_FAILURE_MS) return;
  failing.reported = true;
  lastingFailures.add(error as object);
}

export function noteReadSuccess(workID: string) { failingReads.delete(workID); }

/** The level one record of this failure has. An error is reported at `error`
 * once: the same error can reach the coordinator and several waiting syncs.
 * Outages of the provider or the network, and passing failures until they
 * last, stay warnings. */
export function claimFailureLevel(error: unknown): "warn" | "error" {
  if (isTransientSyncError(error)) return "warn";
  if (typeof error !== "object" || error === null) return "error";
  if (reportedFailures.has(error) || (isPassingReadFailure(error) && !lastingFailures.has(error))) return "warn";
  reportedFailures.add(error);
  return "error";
}
