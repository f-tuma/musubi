import { offers } from "../services";
import { withDeliveryBudgetScope, providerDeferral } from "./provider_budget";
import { currentSyncWorkParking } from "./work_coordinator";
import * as budgetPersistence from "@musubi/db";
import { TaskSchema, unreadTaskDates } from "@musubi/types";
import { claimTaskOutbox, decodeTaskOutboxOperation, assertPinnedOutboxSource, getTaskOutbox, getTaskOutboxPredecessorEvidence, renewTaskOutboxLease, assertTaskOutboxDeliverySource, setTaskOutboxProjection, finishTaskOutbox, acceptTaskOutboxDelivery, TaskOutboxPredecessorError, blocksTaskWrite, taskWriteFailureStatus, isTaskWriteFailureCode, taskProjectionWithoutContent, type TaskOutboxRow } from "@musubi/db";
import type { CalendarAdapter } from "./adapter";
import { deliveryNextAttemptAt, validateDeliveryAttemptOptions, type DeliveryAttemptOptions } from "./delivery_policy";
import { withProviderCallMetrics } from "./provider_http_metrics";
import { ProviderEventWriteError } from "./event_write";
import { jsonTaskProjection, sameTaskProjection, ProviderTaskWriteError } from "./task_write";
import { parseNativeWritePlanV1 } from "@musubi/sync-codec";
import { runClaimedTaskCompatibility, type TaskCompatibilityFinish, type TaskCompatibilityProfile } from "@musubi/sync-runtime";
import { deliverSharedGoogleTaskUpdate, usesSharedGoogleTaskUpdate } from "./google_shared_task_update_delivery";
import { deliverSharedGoogleTaskDelete, usesSharedGoogleTaskDelete } from "./google_shared_task_delete_delivery";
import { deliverSharedGoogleTaskCreate, usesSharedGoogleTaskCreate } from "./google_shared_task_create_delivery";

type AdapterFor = (provider: string) => CalendarAdapter | null;

/** Revalidate the captured source and privacy generation immediately before
 * dispatch. The lifecycle fence is never held across a network request. */
async function admitted(row: TaskOutboxRow, allowDeletedTask = false, pinned = false) {
  return await assertTaskOutboxDeliverySource(row, allowDeletedTask) &&
    (!pinned || await assertPinnedOutboxSource(row, allowDeletedTask));
}

/** Request and scheduler share this exact executor. A committed claim precedes
 * HTTP, and an expired/ambiguous CREATE can only be observed, never replayed. */
export async function deliverTaskOutbox(id: string, adapterFor: AdapterFor, options: DeliveryAttemptOptions = {}) {
  validateDeliveryAttemptOptions(options);
  if (!offers("tasks")) return undefined; // waits until the service is offered again
  const row = await claimTaskOutbox(id);
  if (!row?.leaseToken) return undefined;
  const token = row.leaseToken;
  return withDeliveryBudgetScope(row.provider, row.userID, row.accountID, { operationId: row.id, attemptId: token,
    sourceIncarnationKey: JSON.stringify([row.externalCalendarLinkID, row.providerAccessRevision]) }, async () => {
  const decoded = decodeTaskOutboxOperation(row);
  if (decoded.kind === "blocked") {
    await finishTaskOutbox(row.id, token, "blocked", decoded.code, { uncertain: row.reconciling });
    return getTaskOutbox(row.id);
  }
  const pinned = decoded.kind === "pinned-v1" ? decoded.envelope : undefined;
  const nativePlan = pinned ? parseNativeWritePlanV1(pinned.serializer, row.action, "task", pinned.nativePlan.data) : undefined;
  if (pinned && !nativePlan) {
    await finishTaskOutbox(row.id, token, "blocked", "delivery-serializer-unavailable", { uncertain: row.reconciling });
    return getTaskOutbox(row.id);
  }
  if (pinned && !await assertPinnedOutboxSource(row, true)) {
    await finishTaskOutbox(row.id, token, "blocked", "delivery-source-changed", { uncertain: row.reconciling });
    return getTaskOutbox(row.id);
  }
  // The text of this change is gone, so it is never written. The delete
  // behind it goes on from its own base; a create that may have been sent is
  // only looked up.
  const observeOnly = !!row.payload.contentRemoved && row.action !== "delete";
  // A base without its text equals no remote copy; the version alone decides.
  const known = <T>(baseline: T | null | undefined) => row.payload.contentRemoved ? null : baseline ?? null;
  if (observeOnly && !(row.action === "create" && row.reconciling)) {
    await finishTaskOutbox(row.id, token, "not-needed", null, { uncertain: false, resultRef: row.resultRef, remoteSnapshot: null });
    return getTaskOutbox(row.id);
  }
  if (pinned && !observeOnly && row.provider === "google" && row.action === "create") {
    const adapter = adapterFor(row.provider);
    if (usesSharedGoogleTaskCreate(pinned, adapter))
      return deliverSharedGoogleTaskCreate(row, pinned, adapter!.googleTaskCreateV1!, options);
  }
  if (pinned && row.provider === "google" && row.action === "update") {
    const adapter = adapterFor(row.provider);
    if (usesSharedGoogleTaskUpdate(pinned, adapter))
      return deliverSharedGoogleTaskUpdate(row, pinned, adapter!.googleTaskUpdateV1!, options);
  }
  if (pinned && row.provider === "google" && row.action === "delete") {
    const adapter = adapterFor(row.provider);
    if (usesSharedGoogleTaskDelete(pinned, adapter))
      return deliverSharedGoogleTaskDelete(row, pinned, adapter!.googleTaskDeleteV1!, options);
  }
  // These profiles retain the existing API writers. They are deliberately not
  // provider-package portability or proof of To Do conditionality.
  let adapter: CalendarAdapter | null = null;
  const native = () => adapter!;
  // Dates a CalDAV task holds that the stored state of an old import never
  // read (`unreadTaskDates`): not known when the change was made, so a read
  // differing only in them is no conflict, and a change that leaves the
  // repetition alone keeps them. The read is otherwise compared and the
  // write sent against its etag as always. `datesSeen` holds the dates once
  // a read had them.
  //
  // A delete never asks about them: it removes the task the person saw, and
  // the dates were part of it as long as the calendar kept the stored etag.
  // Once the calendar changed, Musubi cannot tell dates that were there from
  // dates added later; they count as unseen, and the etag check makes the
  // delete conflict as any change does.
  // `readDates`: the dates the last read gave as none.
  let unknownDates: { baseline: unknown; target: unknown } | null = null, datesSeen: string | null = null, readDates: string | undefined;
  const readTask = async (ref: Parameters<NonNullable<CalendarAdapter["readTask"]>>[3], signal: AbortSignal) => {
    readDates = undefined;
    const read = await native().readTask!(row.userID, row.accountID, row.externalCalendarID, ref, signal);
    const dates = read?.projection.recurrence;
    if (!read || !unknownDates || typeof dates !== "string" || dates === (unknownDates.target as { recurrence?: unknown }).recurrence
      || !unreadTaskDates(unknownDates.baseline as Record<string, unknown> | null, read.projection)) return read;
    datesSeen = dates;
    // A repetition edit made without these dates would remove them: it waits
    // until the person, shown them, applies it for exactly these dates.
    if (row.action !== "delete" && (unknownDates.target as { recurrence?: unknown }).recurrence != null && row.payload.replaceUnseenDates !== dates)
      throw new ProviderTaskWriteError("task-unseen-dates");
    readDates = dates;
    return { ...read, projection: { ...read.projection, recurrence: null } };
  };
  const classifyError = (error: unknown) => error instanceof TaskOutboxPredecessorError
    ? new ProviderTaskWriteError("task-provider-conflict") : error instanceof ProviderTaskWriteError ? error : error instanceof ProviderEventWriteError
      ? new ProviderTaskWriteError("task-write-failed", error.outcome, error.providerStatus, error.retryAfterMs) : undefined;
  const finish = async (outcome: TaskCompatibilityFinish) => {
    if (outcome.kind === "failed") {
      const deferral = providerDeferral(outcome.cause);
      if (deferral) {
        const uncertain = row.reconciling || outcome.facts.possibleDispatch || outcome.facts.writerFulfilled;
        await finishTaskOutbox(row.id, token, uncertain ? "unconfirmed" : "retry", "provider-budget-deferred", {
          uncertain, nextAttemptAt: new Date(deferral.retryAtMs), resultRef: outcome.facts.resultRef ?? row.resultRef,
          ...(outcome.facts.acknowledgementProjection === undefined ? {} : { remoteSnapshot: outcome.facts.acknowledgementProjection }),
        });
        return;
      }
    }
    if (outcome.kind === "blocked") {
      // Only this host's prepare stops an attempt, with a write failure code.
      if (!isTaskWriteFailureCode(outcome.code)) throw new Error(`Task delivery stopped with an unknown code: ${outcome.code}.`);
      await finishTaskOutbox(row.id, token, "blocked", outcome.code, { uncertain: row.reconciling });
      return;
    }
    if (outcome.kind === "not-needed") {
      // The version read here was not written by this change, so it is not
      // its result: the change behind follows this change's own base and
      // conflicts when the calendar holds a version nobody saw.
      await finishTaskOutbox(row.id, token, "not-needed", null, { uncertain: false, resultRef: row.resultRef, remoteSnapshot: null });
      return;
    }
    const providerError = outcome.error, facts = outcome.facts;
    // As in the shared Google deliveries: a code outside the list is a failed write.
    const code = providerError && isTaskWriteFailureCode(providerError.code) ? providerError.code : "task-write-failed";
    const retryableStatus = providerError?.providerStatus === 429 || providerError?.providerStatus === 408 || (providerError?.providerStatus ?? 0) >= 500;
    const blocked = blocksTaskWrite(code);
    const resourceAuthFailure = providerError?.providerStatus === 401 && !facts.possibleDispatch;
    const definite = !!providerError && !retryableStatus && !resourceAuthFailure && (providerError.providerStatus != null && providerError.providerStatus < 500 || blocked || code === "task-provider-conflict");
    // Preserve the historical complete-writer-return boundary independently of
    // dispatch. A void DELETE may have returned after observing native absence.
    const definiteRejection = !facts.writerFulfilled && providerError?.outcome === "not-written" && providerError.providerStatus != null && providerError.providerStatus < 500;
    // A read after a lost response found a version that holds none of this
    // change, before writing again: a conflict the person can discard.
    const readConflict = row.reconciling && code === "task-provider-conflict" && providerError?.outcome === "not-written" && !facts.possibleDispatch && !facts.writerFulfilled;
    const uncertain = !readConflict && (row.reconciling || providerError?.outcome === "unconfirmed" || facts.possibleDispatch && !definiteRejection);
    const status = taskWriteFailureStatus(code, uncertain, definite);
    await finishTaskOutbox(row.id, token, status, code, { uncertain, resultRef: facts.resultRef ?? row.resultRef,
      ...(code === "task-unseen-dates" && datesSeen !== null ? { unseenDates: datesSeen } : {}),
      ...(facts.acknowledgementProjection === undefined ? {} : { remoteSnapshot: facts.acknowledgementProjection }),
      nextAttemptAt: deliveryNextAttemptAt(row.attempts, providerError?.retryAfterMs) });
  };
  await withProviderCallMetrics(row.provider, "task", () => runClaimedTaskCompatibility({
    operationId: row.id, attemptId: token, action: row.action, reconciling: row.reconciling, priorResultRef: row.resultRef,
  }, {
    async prepare(signal) {
      if (!await admitted(row, true, !!pinned)) return { kind: "blocked", code: "task-source-changed" };
      const canDispatch = await admitted(row, false, !!pinned);
      if (!canDispatch && !row.reconciling) return { kind: "not-needed" };
      adapter = adapterFor(row.provider);
      if (!adapter || (!pinned && !adapter.projectTask) || !adapter.readTask || !adapter.assertTaskWrite || !adapter.pushTaskCreate || !adapter.pushTaskUpdate || !adapter.pushTaskDelete) throw new ProviderTaskWriteError("task-projection-unavailable");
      const task = TaskSchema.parse(row.payload.task);
      const secondary = row.calendarID !== (task.originCalendarID ?? task.calendarID);
      if (secondary && row.action !== "delete" && task.recurrence) throw new ProviderTaskWriteError("task-recurrence-projection-unsupported");
      const predecessor = await getTaskOutboxPredecessorEvidence(row);
      const expected = Object.freeze({ externalTaskId: predecessor.ref.externalTaskId ?? null,
        etag: predecessor.ref.etag ?? null, icalUid: predecessor.ref.icalUid ?? null });
      const saved = row.payload.dispatchProjection;
      const target = pinned ? pinned.admittedProjection.data : saved?.projection ?? jsonTaskProjection(adapter.projectTask!(task));
      if (pinned && saved && !sameTaskProjection(saved.projection, target)) throw new ProviderTaskWriteError("task-projection-unavailable");
      // Preview failures are rechecked by the existing adapters; an explicitly
      // saved dispatch error remains a durable refusal as before.
      if (saved?.errorCode) throw new ProviderTaskWriteError(saved.errorCode as ProviderTaskWriteError["code"]);
      const profile: TaskCompatibilityProfile = Object.freeze({ kind: "host-only",
        family: row.provider === "google" ? row.action === "create" && row.predecessorID ? "google-predecessor-create" : "google-task" :
          row.provider === "microsoft" ? secondary ? "todo-secondary-refusal" : "todo-home" : row.provider === "caldav" ? "vtodo-resource" : "retained-provider",
        representation: pinned ? "pinned-v1" : "retained-v0" });
      // The original envelope/NULL address stays unchanged. Only deterministic
      // DAV task UUID resources or a fully returned response address recover CREATE.
      if (row.provider === "caldav") unknownDates = { target,
        baseline: saved?.baseline ?? (row.predecessorID ? predecessor.projectionBaseline ?? row.payload.projectionBaseline : row.payload.projectionBaseline) ?? null };
      const recoveryRef = row.resultRef ?? (row.provider === "caldav" ? {
        externalTaskId: `${row.externalCalendarID.replace(/\/?$/, "/")}${task.id}.ics`, icalUid: task.id,
      } : undefined);
      signal.throwIfAborted();
      return { kind: "ready", decoded, profile, task, authority: secondary ? "secondary" : "home", dispatchAllowed: canDispatch && !observeOnly,
        paired: { ref: expected, projectionBaseline: known(predecessor.projectionBaseline), hasPredecessor: !!row.predecessorID },
        projectionBaseline: known(row.payload.projectionBaseline), target, ...(saved ? { saved: { ...saved, baseline: known(saved.baseline) } } : {}),
        recovery: { kind: row.provider === "caldav" ? "task-uuid-resource" : "response-address-only", ...(recoveryRef ? { ref: recoveryRef } : {}) } };
    },
    saveProjection: saved => setTaskOutboxProjection(row.id, token, row.payload.contentRemoved ? taskProjectionWithoutContent(saved, saved.projection) : saved),
    renew: signal => { signal.throwIfAborted(); return renewTaskOutboxLease(row.id, token); },
    beforeMutation: async signal => {
      signal.throwIfAborted();
      return await renewTaskOutboxLease(row.id, token) && await admitted(row, false, !!pinned);
    },
    ack: (evidence, deletionRef, expected, signal) => acceptTaskOutboxDelivery(row, token,
      evidence && readDates !== undefined ? { ...evidence, readDates } : evidence, deletionRef, signal, expected),
    classifyError,
    finish,
  }, {
    read: readTask,
    preflight: async (request, signal) => { await native().assertTaskWrite!(row.userID, row.accountID, row.externalCalendarID, { ...request, signal, nativePlan }); },
    create: (task, mark, signal) => native().pushTaskCreate!(row.userID, row.accountID, row.externalCalendarID, task, mark, signal, nativePlan),
    update: (task, ref, patch, mark, signal) => native().pushTaskUpdate!(row.userID, row.accountID, row.externalCalendarID,
      ref.externalTaskId, datesSeen !== null && !("recurrence" in patch) ? { ...task, recurrence: datesSeen } : task, { ...ref, beforeMutation: mark }, patch, signal, nativePlan),
    delete: (ref, mark, signal) => native().pushTaskDelete!(row.userID, row.accountID, row.externalCalendarID,
      ref.externalTaskId, { ...ref, beforeMutation: mark }, signal),
  }, options));
  return getTaskOutbox(row.id);
  }, { park: currentSyncWorkParking() ? async (retryAtMs, signal) => {
    if (!await budgetPersistence.postponeTaskOutbox(row.id, token, retryAtMs)) throw new Error("Task work lease changed while parking.");
    await currentSyncWorkParking()!(retryAtMs, signal);
  } : undefined });
}
