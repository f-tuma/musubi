import { beginAvailabilityDiscovery, outboxDueAtMs, reconcileAvailabilitySources } from "@musubi/db";
import { offers, offersCollection } from "../services";
import { deliverEventOutbox } from "./event_delivery";
import { deliverTaskOutbox as executeTaskOutbox } from "./task_delivery";
import { diffTaskProjection, jsonTaskProjection, ProviderTaskWriteError } from "./task_write";
import { randomUUID } from "node:crypto";
import { SYNC_PROFILE_V1, SyncCoverageSchema, hasKnownEventTime, EventWriteError, unreadTaskDates, type Event, type Task } from "@musubi/types";
import { config, logger, PROVIDER_WAIT_LIMIT_MS } from "@musubi/config";
import {
  type SyncReadWorkExecution,
  getEventOutboxRow,
  getDueEventOutboxIDs,
  getDueTaskOutboxIDs,
  listGraphFamilyContexts, type GraphFamilyContext, type GraphFamilyObservation,
  beginGraphRead, applyGraphReadBatch, replaceGraphFamilyInTransaction, removeGraphFamilyInTransaction,
  upsertExternalEventInTransaction, deleteExternalEventInTransaction,
  type EventOutboxIntent,
  deleteExternalEvent,
  deleteExternalTask,
  diffEventContent,
  getEventCalendars,
  getExternalEvent,
  getExternalTask,
  assertExternalTaskPush,
  getDisabledExternalCalendarIDs,
  getExternalLinkForCalendar,
  getUserExternalCalendars,
  importExternalCalendar,
  importExternalEvent,
  importExternalTask,
  removeCalendar,
  removeGoogleCalendarMirrors,
  setAccountLabel,
  setCursor,
  setExternalCalendarCapabilities,
  setExternalEventSyncData,
  setExternalTaskSyncData,
  setMemberRole,
  reconcileGoogleCalendarAccess,
  reconcileMicrosoftCalendarAccess,
  reconcileCaldavReadAccess, caldavHasRead,
  sweepExternalEvents,
  sweepExternalTasks,
  upsertExternalEventFromRead,
  upsertExternalEvent,
  replaceExternalEventResource,
  upsertExternalTask,
  discardRefusedTaskChange,
  TaskDiscardError,
  TaskSourceChangedError,
} from "@musubi/db";
import { notifyMembersOf, notifyReadersOf, notifyUser } from "../member_notices";
import type {
  CalendarAdapter,
  EventWriteOperation,
  NormalizedEvent,
  NormalizedChange,
  NormalizedTask,
  TaskReadEvidence,
  TaskPreparedWrite,
} from "./adapter";
import { googleAdapter } from "./adapters/google";
import { caldavAdapter } from "./adapters/caldav";
import { microsoftAdapter } from "./adapters/microsoft";
import {
  isOptionalTaskError,
  ProviderAuthError,
} from "./errors";
import { recordExternalSyncFailure, recordSyncRun, recordSyncObjects, recordSyncDeferral } from "../metrics";
import { recordUsageSyncRun } from "../usage_sync";
import { SyncWorkDeferred, observeSyncRun, observeSyncFailure } from "./sync_outcome";
import { awaitCollectionReads } from "./collection_reads";
import { CalendarReadAccessLost, emptyCalendarReadReport, type CalendarReadReport } from "./read_access_lost";
export { SyncWorkDeferred } from "./sync_outcome";
import { ProviderEventWriteError, requireEventPatch } from "./event_write";
import { withDeliveryDeadline, type DeliveryAttemptOptions } from "./delivery_policy";
import { eventWritePending } from "./event_write_pending";
import { describeSyncWorkFailure } from "./work_failure";
import { type ProviderSyncOptions, runProviderSyncs } from "./orchestrator";
import { createReadAttempt } from "./read_attempt";
import { currentSyncWorkParking, initializeSyncWorkCoordinator, kickSyncWork, submitSyncWork, syncWorkCoordinatorEnabled } from "./work_coordinator";
import { withAccountBudgetScope } from "./provider_budget";
import type { WorkExecutionResult } from "@musubi/sync-runtime";
import {
  ackSyncDiscoveryWork, requestSyncReadWork, claimSyncReadWork, renewSyncReadWork,
  deferSyncReadWork, getSyncReadWorkStatus, prepareGraphReadConfiguration,
  postponeSyncReadWork, SyncReadWorkChanged, endSyncReadFailurePauses,
  type SyncReadWorkAddress, type SyncWorkReference, type SyncWorkFamily,
} from "@musubi/db";
import { providerDeferral } from "@musubi/sync-runtime";
import { executeOutlookMove } from "./outlook_moves";

// provider -> adapter. Register new providers here.
const adapters: Record<string, CalendarAdapter> = {
  google: googleAdapter,
  caldav: caldavAdapter,
  microsoft: microsoftAdapter,
};

export function getAdapter(provider: string): CalendarAdapter | null {
  return adapters[provider] ?? null;
}

/** With `refuseRecurrence`, a repetition change the task's home calendar
 * cannot store is refused here, before anything is saved, with the reason the
 * form shows. The home calendar alone decides: a linked calendar that cannot
 * store the change never refuses the edit, it only blocks its own delivery,
 * as every destination does for an edit that leaves the repetition alone. */
export async function prepareTaskWrites(task: Task, actions: readonly { calendarID: string; action: "create" | "update" | "delete" }[],
  // `from`: the task version an edit was made from, so a delivery status
  // names only what the person changed.
  options: { refuseRecurrence?: boolean; from?: Task } = {}): Promise<TaskPreparedWrite[]> {
  const prepared: TaskPreparedWrite[] = [];
  for (const { calendarID, action } of actions) {
    const source = await getExternalLinkForCalendar(calendarID);
    if (!source) continue;
    const captured = { calendarID, action, externalCalendarLinkID: source.id, provider: source.provider, userID: source.userID, accountID: source.accountID, externalCalendarID: source.externalCalendarID, providerAccessRevision: source.providerAccessRevision };
    const adapter = getAdapter(source.provider);
    let projection = {};
    let baseline = null;
    let patch = {};
    let errorCode: string | undefined;
    let legacyRecurrence = false;
    let edited: string[] | undefined;
    let heal: { read: TaskReadEvidence; externalTaskId: string } | undefined;
    try {
      if (source.disabled || !source.supportsTasks || !adapter?.projectTask || !adapter.assertTaskWrite) throw new ProviderTaskWriteError("task-source-read-only");
      const secondary = secondaryOf(task, calendarID);
      if (secondary && action !== "delete" && task.recurrence) throw new ProviderTaskWriteError("task-recurrence-projection-unsupported");
      projection = jsonTaskProjection(adapter.projectTask(task));
      const external = await getExternalTask(source.provider, task.id, source.externalCalendarID, calendarID, { sourceID: source.id, accountID: source.accountID, providerAccessRevision: source.providerAccessRevision });
      baseline = external?.projectionBaseline ?? null;
      patch = baseline ? diffTaskProjection(baseline, projection) : projection;
      if (options.from) edited = Object.keys(diffTaskProjection(jsonTaskProjection(adapter.projectTask(options.from)), projection)).sort();
      // A pending CREATE may not yet have an address. The immutable predecessor
      // resolves it in the executor; preflight never sends a speculative POST.
      if (action !== "delete" || external) {
        const checked = await withDeliveryDeadline(signal => adapter.assertTaskWrite!(source.userID, source.accountID, source.externalCalendarID, { task, action: action === "update" && !external ? "create" : action, external: external ?? undefined, projection, secondary, signal }));
        legacyRecurrence = checked?.legacyRecurrence === true;
        if (checked?.read && external && !secondary && source.provider === "caldav" && unreadTaskDates(baseline, checked.read.projection)) heal = { read: checked.read, externalTaskId: external.externalTaskId };
      }
    } catch (error) {
      if (options.refuseRecurrence && action !== "delete" && !secondaryOf(task, calendarID) && error instanceof ProviderTaskWriteError && error.code === "task-recurrence-projection-unsupported")
        throw new EventWriteError("recurrence", "unsupported", error.detail?.endsWith("No changes were saved.") ? error.detail
          : `This calendar cannot store this repetition${error.detail ? ` (${error.detail.replace(/\.$/, "")})` : ""}. No changes were saved.`);
      // No provider validation result exists for a scheduler/budget refusal.
      // Keep the frozen projection; the real executor must preflight it again.
      if (!providerDeferral(error)) errorCode = error instanceof ProviderTaskWriteError ? error.code : "task-write-failed";
    }
    // An edit made before the next read of a task imported without its dates:
    // the read just made heals it as a pull would, and the edit is refused as
    // made on an older revision, so the user sees the dates before saving.
    if (heal?.read.task) {
      const values = toTaskValues(heal.read.task);
      if (await upsertExternalTask(source.provider, source.userID, calendarID, source.externalCalendarID, heal.externalTaskId, values, heal.read.ref.etag ?? null, heal.read.ref.icalUid ?? null, undefined,
        { sourceID: source.id, accountID: source.accountID, providerAccessRevision: source.providerAccessRevision },
        adapter!.projectTask!({ ...values, id: heal.read.task.externalId, creatorID: source.userID, calendarID }))) throw new TaskSourceChangedError();
    }
    prepared.push({ ...captured, providerProjection: { version: 1, projection, baseline, patch, ...(errorCode ? { errorCode } : {}), ...(legacyRecurrence ? { legacyRecurrence: true as const } : {}), ...(edited ? { edited } : {}) } });
  }
  return prepared;
}

/** Reads the task's home calendar for a discard of a change it refused and
 * applies that version as a pull does (see `discardRefusedTaskChange`).
 * Throws `TaskDiscardError` when there is nothing to go back to or the task
 * changed meanwhile. Returns the deliveries queued for linked calendars. */
export async function discardTaskChangeFromCalendar(local: Task, operationID: string, calendarID: string) {
  const taskID = local.id, expectedRevision = local.revision!;
  const source = await getExternalLinkForCalendar(calendarID);
  const adapter = source && getAdapter(source.provider);
  if (!source || !adapter?.readTask || !adapter.projectTask) throw new TaskDiscardError("stale");
  const scope = { sourceID: source.id, accountID: source.accountID, providerAccessRevision: source.providerAccessRevision };
  const external = await getExternalTask(source.provider, taskID, source.externalCalendarID, calendarID, scope);
  if (!external) throw new TaskDiscardError("no-calendar-version");
  let read: Awaited<ReturnType<NonNullable<CalendarAdapter["readTask"]>>>;
  // A failed read changes nothing; the user can try again.
  try { read = await withDeliveryDeadline(signal => adapter.readTask!(source.userID, source.accountID, source.externalCalendarID, external, signal)); }
  catch (error) { logger.warn("tasks.discard.read_failed", { taskID, calendarID, error }); throw new TaskDiscardError("unavailable"); }
  if (!read) return discardRefusedTaskChange(taskID, operationID, { revision: expectedRevision, etag: external.etag ?? null },
    { provider: source.provider, calendarID, externalTaskID: external.externalTaskId, scope, gone: true });
  if (!read.task) throw new Error(`${source.provider} task read has no task to apply.`);
  if (read.ref.externalTaskId !== external.externalTaskId) throw new TaskDiscardError("stale");
  const values = toTaskValues(read.task);
  return discardRefusedTaskChange(taskID, operationID, { revision: expectedRevision, etag: external.etag ?? null }, {
    provider: source.provider, userID: source.userID, calendarID, externalCalendarID: source.externalCalendarID, externalTaskID: external.externalTaskId,
    values, etag: read.ref.etag ?? null, icalUid: read.ref.icalUid ?? null, scope,
    projection: adapter.projectTask({ ...values, id: read.task.externalId, creatorID: source.userID, calendarID }), local: adapter.projectTask(local),
  });
}

function secondaryOf(task: Task, calendarID: string) {
  return calendarID !== (task.originCalendarID ?? task.calendarID);
}

export async function deliverTaskOutbox(id: string, adapterFor: (provider: string) => CalendarAdapter | null = getAdapter) {
  if (syncWorkCoordinatorEnabled()) {
    await submitSyncWork({ family: "task-delivery", id });
    return;
  }
  return executeTaskDeliveryAndNotify(id, adapterFor);
}

async function executeTaskDeliveryAndNotify(id: string, adapterFor: (provider: string) => CalendarAdapter | null = getAdapter) {
  const result = await executeTaskOutbox(id, adapterFor);
  if (result) {
    if (!["completed", "not-needed", "cancelled"].includes(result.status)) recordExternalSyncFailure("push", result.provider);
    await notifyMembersOf([result.calendarID], "external_sync", {}, [result.userID]);
  }
  return result;
}

export async function drainTaskOutbox() {
  if (syncWorkCoordinatorEnabled()) { kickSyncWork(); return; }
  const candidates = await getDueTaskOutboxIDs(40);
  let next = 0;
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (next < candidates.length) {
      const { id } = candidates[next++];
      try { await deliverTaskOutbox(id); }
      catch { logger.error("sync.task_outbox.persistence_failed", { code: "delivery-state-unavailable" }); }
    }
  }));
}

export async function deliverEventOutboxAndNotify(id: string) {
  if (syncWorkCoordinatorEnabled()) {
    try { await submitSyncWork({ family: "event-delivery", id }); } catch { /* Shared host records bounded failure. */ }
    return;
  }
  return executeEventDeliveryAndNotify(id);
}

async function executeEventDeliveryAndNotify(id: string) {
  try {
    const result = await deliverEventOutbox(id, getAdapter);
    if (!result) return;
    if (!["completed", "not-needed", "cancelled"].includes(result.status))
      recordExternalSyncFailure("push", result.provider);
    await notifyMembersOf([result.calendarID], "external_sync", {}, [result.userID]);
    return result;
  } catch {
    // Never log driver-bound JSON or provider content. Persisted work survives.
    recordExternalSyncFailure("push", "all");
    logger.error("sync.event_outbox.persistence_failed", { code: "delivery-state-unavailable" });
  }
}

export async function drainEventOutbox() {
  if (syncWorkCoordinatorEnabled()) { kickSyncWork(); return; }
  const candidates = await getDueEventOutboxIDs(40);
  let next = 0;
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (next < candidates.length) {
      const { id } = candidates[next++];
      await deliverEventOutboxAndNotify(id);
    }
  }));
}

// NormalizedEvent -> the primitive column values the DB layer expects.
// (organizer is NOT NULL in the schema; color comes from the calendar.)
function toEventValues(n: NormalizedEvent, calColor: string) {
  return {
    title: n.title,
    color: calColor,
    start: n.start,
    end: n.end,
    isAllDay: n.isAllDay,
    description: n.description,
    location: n.location,
    organizer: n.organizer ?? "",
    recurrence: n.recurrence,
    url: n.url,
  };
}

function toTaskValues(task: NormalizedTask) {
  return {
    title: task.title,
    description: task.description,
    status: task.status,
    start: task.start,
    due: task.due,
    isAllDay: task.isAllDay,
    completedAt: task.completedAt,
    percentComplete: task.percentComplete,
    priority: task.priority,
    recurrence: task.recurrence,
    relatedTo: task.relatedTo,
    sequence: task.sequence,
    url: task.url,
  };
}

type ExternalChangeWriter = {
  replaceResource?(externalID: string, events: NormalizedEvent[]): Promise<boolean>;
  deleteEvent(externalID: string): Promise<boolean>;
  deleteTask(externalID: string): Promise<boolean>;
  upsertEvent(event: NormalizedEvent): Promise<boolean>;
  upsertTask(task: NormalizedTask): Promise<boolean>;
  sweepEvents(seenExternalIDs: string[]): Promise<number>;
  sweepTasks(seenExternalIDs: string[]): Promise<number>;
};

/** Apply one complete provider collection delta without mixing VEVENT and VTODO sweeps. */
export async function reconcileExternalChanges(
  changes: NormalizedChange[],
  reset: boolean | undefined,
  writer: ExternalChangeWriter,
): Promise<number> {
  let changed = 0;
  const seenEvents: string[] = [];
  const seenTasks: string[] = [];

  for (const change of changes) {
    if (change.kind === "event-absence") {
      // Absence is not a generic tombstone. Only the fenced Graph host path
      // below may interpret its separately verified native evidence.
      seenEvents.push(change.externalId);
    } else if (change.kind === "event-resource") {
      if (!writer.replaceResource) throw new Error("Complete event resource writer is unavailable.");
      seenEvents.push(...change.events.map(event => event.externalId));
      if (await writer.replaceResource(change.externalId, change.events)) changed++;
    } else if (change.kind === "event") {
      if (change.data.status === "cancelled") {
        if (await writer.deleteEvent(change.data.externalId)) changed++;
      } else {
        seenEvents.push(change.data.externalId);
        if (await writer.upsertEvent(change.data)) changed++;
      }
    } else if (change.data.deleted) {
      if (await writer.deleteTask(change.data.externalId)) changed++;
    } else {
      seenTasks.push(change.data.externalId);
      if (await writer.upsertTask(change.data)) changed++;
    }
  }

  if (reset) {
    changed += await writer.sweepEvents(seenEvents);
    changed += await writer.sweepTasks(seenTasks);
  }
  return changed;
}

async function reconcileMicrosoftAccessAndNotify(...args: Parameters<typeof reconcileMicrosoftCalendarAccess>) {
  const calendars = await reconcileMicrosoftCalendarAccess(...args);
  if (!calendars) return;
  await notifyMembersOf(calendars, "external_sync", {}, [args[0]]);
}

async function reconcileCaldavAccessAndNotify(...args: Parameters<typeof reconcileCaldavReadAccess>) {
  const calendars = await reconcileCaldavReadAccess(...args);
  if (!calendars) return;
  await notifyMembersOf(calendars, "external_sync", {}, [args[0]]);
}

async function reconcileGoogleAccessAndNotify(...args: Parameters<typeof reconcileGoogleCalendarAccess>) {
  const calendars = await reconcileGoogleCalendarAccess(...args);
  if (!calendars) return;
  // Publish the committed downgrade before any subsequent provider fetch can
  // fail. Linked-calendar readers must refresh the same shared canonical row.
  await notifyMembersOf(calendars, "external_sync", {}, [args[0]]);
}

// A user who lost their last link is absent from subsequent event deltas.
// Include the accepted local revision so a delayed removal cannot evict a newer row.
async function notifyExternalEventUnlinks(
  calendarID: string,
  unlinks: { id: string; revision: number }[],
) {
  for (const { id, revision } of unlinks)
    await notifyMembersOf([calendarID], "event_removed", { id, revision }, [], () => getEventCalendars(id));
}

// Pull: reconcile calendars, then pull each calendar's changes into Musubi. Scoped
// to ONE connected account of the provider.
/** The selection policy is stable across event edits. Configured read semantics
 * change the source generation; rolling window bounds belong to coverage. */
function graphReadConfigurationFingerprint() {
  return JSON.stringify({
    profile: SYNC_PROFILE_V1,
    reader: "graph-calendar-view-v2",
    eventTimeEdits: config.api.eventTimeEditsEnabled,
    rsvpOccurrences: config.api.providerRsvpEditsEnabled,
    trackedFamilies: "complete-finite-native-v1",
    deletion: "graph-event-double-404-calendar-v1",
  });
}

export async function discoverProviderAccount(
  adapter: CalendarAdapter,
  userID: string,
  account: { id: string; label: string },
  readWork?: SyncReadWorkExecution,
) {
  const provider = adapter.provider;
  const accountId = account.id;

  logger.debug("sync.account.started", { provider, userId: userID, accountId });

  // keep the human label fresh on this account's calendars
  await setAccountLabel(provider, userID, accountId, account.label, readWork);

  // 1. reconcile the calendar list
  const availabilityContext = provider === "google" && config.api.googleAvailabilityEnabled && offers("calendar") ? await beginAvailabilityDiscovery(userID, accountId, readWork) : undefined;
  const { calendars: remote, taskListsComplete, availabilityCalendars, eventCalendarsComplete = true, eventCalendarDiscoveryError } = await adapter.listCalendars(
    userID,
    accountId,
  );
  if (!eventCalendarsComplete && (!(eventCalendarDiscoveryError instanceof Error) ||
    remote.some(calendar => calendar.supportsTasks !== true || calendar.supportsEvents !== false)))
    throw new Error("Incomplete event discovery requires failure evidence and Tasks-only observations.");
  const remoteIDs = new Set(remote.map((c) => c.externalId));
  logger.debug("sync.account.calendars_discovered", {
    provider,
    userId: userID,
    accountId,
    calendars: remote.length,
  });

  // Google discovery only returns after all Events pages succeed; free/busy
  // grants are excluded from its authoritative detail-calendar set.
  const absent = (await getUserExternalCalendars(provider, userID, accountId)).filter(link =>
    offersCollection(link) && !remoteIDs.has(link.externalCalendarID) &&
    (!link.supportsEvents || eventCalendarsComplete) &&
    (!link.supportsTasks || taskListsComplete) &&
    (link.supportsEvents || link.supportsTasks || eventCalendarsComplete));
  const changedCalendarIDs: string[] = [];
  if (provider === "google" || provider === "microsoft" || provider === "caldav") {
    const removed = await removeGoogleCalendarMirrors(userID, accountId, absent.filter(link => provider === "caldav" || link.supportsEvents), provider as "google" | "microsoft" | "caldav", readWork);
    if (removed.calendarIDs.length) {
      // Memberships were captured before source deletion. Publish the committed
      // invalidation even when a later unrelated calendar fetch fails.
      await notifyMembersOf([], "external_sync", {}, removed.userIDs);
      changedCalendarIDs.push(...removed.calendarIDs);
    }
  }
  if (availabilityContext && availabilityCalendars) {
    await reconcileAvailabilitySources(userID, availabilityContext, availabilityCalendars, account.label, readWork);
    notifyUser(userID, "external_sync", {});
  }
  for (const link of absent) {
    if (!["google", "microsoft", "caldav"].includes(provider) || provider !== "caldav" && !link.supportsEvents) await removeCalendar(link.calendarID, readWork);
  }
  // new remote calendar -> import; existing -> keep the read-only flag fresh
  // (also self-heals calendars imported before readOnly existed, e.g. holidays)
  const links = await getUserExternalCalendars(provider, userID, accountId);
  const disabled = new Set(
    await getDisabledExternalCalendarIDs(provider, userID, accountId),
  );
  for (const cal of remote) {
    if (disabled.has(cal.externalId)) continue; // user opted this calendar out of sync
    if (!offersCollection(cal)) continue; // a service that is off neither imports nor changes anything
    const desiredRole = cal.readOnly ? "viewer" : "owner";
    const capabilities = {
      supportsEvents: cal.supportsEvents ?? true,
      supportsTasks: cal.supportsTasks ?? false,
      providerDefaultCalendar: cal.providerDefaultCalendar ?? null,
    };
    const link = links.find((l) => l.externalCalendarID === cal.externalId);
    if (link) {
      if (provider === "google" && cal.googleAccessRole && capabilities.supportsEvents)
        await reconcileGoogleAccessAndNotify(userID, accountId, link.calendarID, cal.googleAccessRole, readWork);
      else if (provider === "microsoft" && cal.microsoftAccess && capabilities.supportsEvents) await reconcileMicrosoftAccessAndNotify(userID, accountId, link.calendarID, cal.microsoftAccess, readWork);
      else if (provider === "caldav" && cal.caldavAccess) await reconcileCaldavAccessAndNotify(userID, accountId, link.calendarID, cal.caldavAccess, !!cal.readOnly, readWork);
      else await setMemberRole(userID, link.calendarID, desiredRole, readWork);
      await setExternalCalendarCapabilities(
        provider,
        userID,
        accountId,
        cal.externalId,
        capabilities,
        readWork,
      );
    } else {
      const imported = await importExternalCalendar(
        provider,
        userID,
        accountId,
        account.label,
        cal,
        desiredRole,
        readWork,
      );
      if (provider === "google" && cal.googleAccessRole && capabilities.supportsEvents)
        await reconcileGoogleAccessAndNotify(userID, accountId, imported.id, cal.googleAccessRole, readWork);
      else if (provider === "microsoft" && cal.microsoftAccess && capabilities.supportsEvents) await reconcileMicrosoftAccessAndNotify(userID, accountId, imported.id, cal.microsoftAccess, readWork);
      else if (provider === "caldav" && cal.caldavAccess) await reconcileCaldavAccessAndNotify(userID, accountId, imported.id, cal.caldavAccess, !!cal.readOnly, readWork);
    }
  }

  const currentLinks = (await getUserExternalCalendars(provider, userID, accountId)).filter(link =>
    offersCollection(link) && (eventCalendarsComplete || link.supportsTasks && !link.supportsEvents) &&
    (!(link.supportsTasks && !link.supportsEvents) || remoteIDs.has(link.externalCalendarID)));
  return { links: currentLinks, changedCalendarIDs, eventCalendarDiscoveryError: offers("calendar") ? eventCalendarDiscoveryError : undefined, remoteCount: remote.length };
}

/** The one service read from a collection that holds events and tasks while the
 * other is off. Its checkpoint says so, and serves only the same kind of read:
 * once the other service is back, the collection is read whole again. */
function onlyService(link: { supportsEvents: boolean; supportsTasks: boolean }) {
  if (!link.supportsEvents || !link.supportsTasks || offers("calendar") === offers("tasks")) return undefined;
  return offers("calendar") ? "calendar" : "tasks";
}
function readableCursor(cursor: string | null, only: ReturnType<typeof onlyService>) {
  const [mark, service] = /^only-(calendar|tasks) /.exec(cursor ?? "") ?? [];
  return !mark ? cursor : service === only ? cursor!.slice(mark.length) : null;
}

type ProviderCollection = Awaited<ReturnType<typeof getUserExternalCalendars>>[number];
export type ProviderCollectionSyncResult = {
  kind: "complete" | "optional-unavailable" | "read-unavailable";
  changedCalendarIDs: string[];
};

/** One native stream per reconciled collection. DAV's mixed stream keeps one cursor. */
export async function syncProviderCollection(
  adapter: CalendarAdapter,
  userID: string,
  account: { id: string; label: string },
  link: ProviderCollection,
  readWork?: SyncReadWorkExecution,
): Promise<ProviderCollectionSyncResult> {
  const provider = adapter.provider;
  const accountId = account.id;
  const changedCalendarIDs: string[] = [];
  const accessContext = (provider === "caldav" || ["google", "microsoft"].includes(provider) && link.providerAccessRole !== null) && (link.supportsEvents || provider === "caldav" && link.supportsTasks) ? { provider: provider as "google" | "caldav" | "microsoft", linkID: link.sourceID, revision: link.providerAccessRevision, userID, accountID: accountId, externalCalendarID: link.externalCalendarID } : undefined;
  if (provider === "caldav" && caldavHasRead(link.providerAccessRole) === false) return { kind: "read-unavailable", changedCalendarIDs };
  if (!offersCollection(link)) {
    // A read asked for before the service was switched off: settled unread,
    // with its checkpoint kept for when the service is back.
    await setCursor(link.calendarID, link.cursor, accessContext, readWork, { unread: true });
    return { kind: "complete", changedCalendarIDs };
  }
  const taskOnly = link.supportsTasks && !link.supportsEvents;
  const readsEvents = offers("calendar"), readsTasks = link.supportsTasks && offers("tasks"), only = onlyService(link);
  const graphRead = provider === "microsoft" && !taskOnly
    ? await beginGraphRead({ userID, accountID: accountId, calendarID: link.calendarID,
      sourceID: link.sourceID, configurationFingerprint: graphReadConfigurationFingerprint() })
    : undefined;
  const calendarStartedAt = performance.now();
  const taskReadStartedAt = new Date();
  let fetched;
  const families: { context: GraphFamilyContext; observation: GraphFamilyObservation | null }[] = [];
  const excludedEventIDs = new Set<string>(), excludedSeriesIDs = new Set<string>();
  try {
    if (provider === "microsoft" && !taskOnly) {
      for (const context of await listGraphFamilyContexts(userID, accountId, link.calendarID)) {
        if (!adapter.readGraphFamily) throw new Error("Complete Graph family reader is unavailable.");
        const mapping = context.mappings.find(value => value.eventID === context.root.id)!;
        const native = await adapter.readGraphFamily(userID, accountId, link.externalCalendarID, { ...context.root, calendars: [link.calendarID] }, { externalEventId: mapping.externalEventID, icalUid: mapping.icalUid, etag: mapping.etag });
        if (!native) {
          if (!graphRead?.readAuthorityVerified)
            throw new Error("Missing Graph family requires current full-read authority.");
          families.push({ context, observation: null });
          excludedSeriesIDs.add(mapping.externalEventID);
          for (const value of context.mappings) excludedEventIDs.add(value.externalEventID);
          continue;
        }
        const project = (event: NormalizedEvent): GraphFamilyObservation["master"] => {
          if (!event.timeModel || !event.icalUid || !event.providerState) throw new Error("Incomplete Graph family projection.");
          return { creationOperationID: event.creationOperationID, externalID: event.externalId, icalUid: event.icalUid, etag: event.etag ?? null, providerState: event.providerState, values: { ...toEventValues(event, link.calColor), timeModel: event.timeModel } };
        };
        const observation: GraphFamilyObservation = { master: project(native.master), instances: native.instances.map(value => {
          if (!value.originalStart) throw new Error("Missing Graph original identity.");
          return { ...project(value), originalStart: value.originalStart };
        }), cancelled: native.cancelled };
        families.push({ context, observation });
        excludedSeriesIDs.add(mapping.externalEventID);
        for (const id of [mapping.externalEventID, ...context.mappings.map(value => value.externalEventID), ...native.instances.map(value => value.externalId)]) excludedEventIDs.add(id);
      }
    }
    fetched = await adapter.fetchChanges(
      userID,
      accountId,
      link.externalCalendarID,
      graphRead ? graphRead.cursor : readableCursor(link.cursor, only),
      graphRead ? {
        excludedEventIDs: [...excludedEventIDs], excludedSeriesIDs: [...excludedSeriesIDs],
        knownEventIDs: graphRead.knownEventIDs,
        microsoftReadAuthorityVerified: graphRead.readAuthorityVerified,
      } : families.length ? { excludedEventIDs: [...excludedEventIDs], excludedSeriesIDs: [...excludedSeriesIDs] } : undefined,
    );
  } catch (error) {
    if (
      !taskOnly ||
      (provider !== "google" && provider !== "microsoft") ||
      !isOptionalTaskError(error)
    )
      throw error;
    logger.warn("sync.tasks.fetch_unavailable", {
      provider,
      userId: userID,
      accountId,
      calendarId: link.calendarID,
    });
    return { kind: "optional-unavailable", changedCalendarIDs };
  }
  const { changes, nextCursor } = fetched;
  if (graphRead) {
    const coverage = SyncCoverageSchema.parse(fetched.coverage);
    if (coverage.kind !== "window" || !coverage.complete || !nextCursor)
      throw new Error("Graph read requires a complete, scoped window checkpoint.");
    // Every native GET/hydration has finished. Database effects and the
    // checkpoint now share the current source incarnation and lifecycle fence.
    const committed = await applyGraphReadBatch(graphRead, {
      coverage, nextCursor, configurationFingerprint: graphReadConfigurationFingerprint(),
    }, async (tx, currentAccess) => {
      if (graphReadConfigurationFingerprint() !== graphRead.configurationFingerprint)
        throw new Error("Graph read configuration changed before apply.");
      const unlinks: { id: string; revision: number }[] = [];
      let changed = 0;
      for (const family of families) {
        const result = family.observation
          ? await replaceGraphFamilyInTransaction(tx, family.context, family.observation)
          : await removeGraphFamilyInTransaction(tx, family.context);
        readWork?.progress?.();
        if (result.changed) changed++;
      }
      for (const change of changes) {
        if (change.kind === "event-absence") {
          // Both native proof and current host authority are necessary. An
          // unmapped @removed cannot poison future creates with a tombstone.
          if (!change.deletionEvidence || !graphRead.readAuthorityVerified ||
              !graphRead.knownEventIDs.includes(change.externalId)) continue;
          const result = await deleteExternalEventInTransaction(tx, provider, link.calendarID, change.externalId, currentAccess);
          if (result.changed) changed++;
          if (result.unlinked) unlinks.push(result.unlinked);
        } else if (change.kind === "event") {
          const event = change.data;
          if (event.status === "cancelled") {
            const result = await deleteExternalEventInTransaction(tx, provider, link.calendarID, event.externalId, currentAccess);
            if (result.changed) changed++;
            if (result.unlinked) unlinks.push(result.unlinked);
          } else if (await upsertExternalEventInTransaction(tx, false,
            provider, userID, link.calendarID, link.externalCalendarID, event.externalId,
            toEventValues(event, link.calColor), event.etag ?? null, event.icalUid ?? null, event.creationOperationID,
            event.timeModel ? { timeModel: event.timeModel, externalSeriesID: event.externalSeriesID,
              originalStart: event.originalStart, isCanceled: event.isCanceled } : undefined,
            event.providerOccurrence, event.providerState, event.reminderTimeEvidence, event.sourceSeriesID, currentAccess,
          )) changed++;
        } else {
          throw new Error("Unexpected resource family in a Graph event read.");
        }
        readWork?.progress?.();
      }
      // Window absence has no destructive sweep. All canonical rows, binding
      // IDs, native addresses, original slots and pending writes are retained.
      return { changed, unlinks };
    }, readWork);
    try {
      await notifyExternalEventUnlinks(link.calendarID, committed.unlinks);
    } finally {
      if (committed.changed) changedCalendarIDs.push(...await notifyReadersOf(link.calendarID, userID));
    }
    recordSyncObjects(provider, changes.filter(({ kind }) => kind === "event").length, 0);
    logger.debug("sync.calendar.completed", {
      provider, userId: userID, accountId, calendarId: link.calendarID,
      fetchedEvents: changes.filter(({ kind }) => kind === "event").length, fetchedTasks: 0,
      changedObjects: committed.changed, coverage: coverage.kind, fullSet: false,
      durationMs: Math.round((performance.now() - calendarStartedAt) * 10) / 10,
    });
    return { kind: "complete", changedCalendarIDs };
  }
  // A grant-invalidated Google cursor requires authoritative reconciliation
  // even when known-time editing is disabled. The adapter fully pages this list.
  const reset = fetched.reset || (["google", "microsoft"].includes(provider) && !!accessContext && link.cursor === null);

  const unlinkedEventIDs: { id: string; revision: number }[] = [];
  const onUnlink = (id: string, revision: number) => {
    unlinkedEventIDs.push({ id, revision });
  };
  let changed = 0;
  let googleReadChanged = false;
  const trackGoogleRead = async <T extends boolean | number>(write: Promise<T>): Promise<T> => {
    const result = await write;
    if (["google", "microsoft", "caldav"].includes(provider) && result) googleReadChanged = true;
    return result;
  };
  const taskScope = { sourceID: link.sourceID, accountID: accountId, providerAccessRevision: link.providerAccessRevision, readStartedAt: taskReadStartedAt, readWork };
  try {
    changed += await reconcileExternalChanges(changes, reset, {
      replaceResource: (resourceID, observations) => !readsEvents ? Promise.resolve(false) : trackGoogleRead(replaceExternalEventResource(provider, userID, link.calendarID, link.externalCalendarID, resourceID, observations.map(event => {
        if (!event.timeModel || !event.icalUid) throw new Error("Resource observation requires a time model and UID.");
        return { providerState: event.providerState, externalId: event.externalId, values: toEventValues(event, link.calColor), etag: event.etag ?? null, icalUid: event.icalUid, time: { timeModel: event.timeModel, externalSeriesID: event.externalSeriesID, originalStart: event.originalStart, isCanceled: event.isCanceled } };
      }), accessContext, readWork)),
      deleteEvent: (externalID) =>
        !readsEvents ? Promise.resolve(false) : trackGoogleRead(deleteExternalEvent(provider, link.calendarID, externalID, onUnlink, accessContext, readWork)),
      deleteTask: (externalID) =>
        readsTasks ? trackGoogleRead(deleteExternalTask(provider, link.calendarID, externalID, accessContext, taskScope)) : Promise.resolve(false),
      upsertEvent: (event) =>
        !readsEvents ? Promise.resolve(false) : trackGoogleRead(upsertExternalEventFromRead(
          readWork,
          provider,
          userID,
          link.calendarID,
          link.externalCalendarID,
          event.externalId,
          toEventValues(event, link.calColor),
          event.etag ?? null,
          event.icalUid ?? null,
          event.creationOperationID,
          event.timeModel ? { timeModel: event.timeModel, externalSeriesID: event.externalSeriesID, originalStart: event.originalStart, isCanceled: event.isCanceled } : undefined,
          event.providerOccurrence,
          event.providerState,
          event.reminderTimeEvidence,
          event.sourceSeriesID,
          accessContext,
        )),
      upsertTask: (task) =>
        readsTasks ? trackGoogleRead(upsertExternalTask(
          provider,
          userID,
          link.calendarID,
          link.externalCalendarID,
          task.externalId,
          toTaskValues(task),
          task.etag ?? null,
          task.icalUid ?? null,
          accessContext,
          taskScope,
          adapter.projectTask?.({ ...toTaskValues(task), id: task.externalId, creatorID: userID, calendarID: link.calendarID }),
        )) : Promise.resolve(false),
      sweepEvents: (seenExternalIDs) =>
        !readsEvents ? Promise.resolve(0) : trackGoogleRead(sweepExternalEvents(
          provider,
          link.calendarID,
          seenExternalIDs,
          onUnlink,
          accessContext,
          readWork,
        )),
      sweepTasks: (seenExternalIDs) =>
        readsTasks ? trackGoogleRead(sweepExternalTasks(provider, link.calendarID, seenExternalIDs, accessContext, taskScope)) : Promise.resolve(0),
    });
  } finally {
    // Earlier unlinks have committed even if a later resource fails.
    try {
      await notifyExternalEventUnlinks(link.calendarID, unlinkedEventIDs);
    } finally {
      // Include committed partial reads if a later item fails. A linked-only
      // reader must hear about restoration as well as the earlier redaction.
      if (googleReadChanged) changedCalendarIDs.push(...await notifyReadersOf(link.calendarID, userID));
    }
  }

  if (changed > 0) changedCalendarIDs.push(link.calendarID);
  await setCursor(link.calendarID, only && nextCursor !== null ? `only-${only} ${nextCursor}` : nextCursor, accessContext, readWork);
  recordSyncObjects(provider, changes.filter(({ kind }) => kind === "event").length, changes.filter(({ kind }) => kind === "task").length);
  logger.debug("sync.calendar.completed", {
    provider,
    userId: userID,
    accountId,
    calendarId: link.calendarID,
    fetchedEvents: changes.filter(({ kind }) => kind === "event").length,
    fetchedTasks: changes.filter(({ kind }) => kind === "task").length,
    changedObjects: changed,
    fullSet: !!reset,
    durationMs: Math.round((performance.now() - calendarStartedAt) * 10) / 10,
  });
  return { kind: "complete", changedCalendarIDs };
}


type DiscoveryReceipt = Awaited<ReturnType<typeof discoverProviderAccount>>;
type CollectionRead = { workID: string; requestedGeneration: string; sourceID: string; name: string };
type ReadReceipt = {
  generation: string; bindingToken: string;
  changedCalendarIDs: string[];
  discovery?: DiscoveryReceipt;
  collections?: CollectionRead[];
  optionalUnavailable?: true;
};
// Request waiters consume local result details; only DB generations grant
// completion. Bounded receipts contain no native payloads or credentials.
const readReceipts = new Map<string, ReadReceipt>();
// The error of the last read that failed in this process. The work row decides
// whether it still counts: another process may have read the source since.
type ReadFailure = { generation: string; bindingToken: string; error: unknown };
const readFailures = new Map<string, ReadFailure>();
function saveBounded<T>(saved: Map<string, T>, workID: string, value: T) {
  saved.delete(workID); saved.set(workID, value);
  while (saved.size > 2000) saved.delete(saved.keys().next().value!);
}
function readConfiguration(provider: string, stream: SyncReadWorkAddress["stream"]) {
  if (provider === "microsoft" && stream === "events") return graphReadConfigurationFingerprint();
  return JSON.stringify({ profile: SYNC_PROFILE_V1, reader: "queued-read-v1", provider, stream,
    eventTimeEdits: config.api.eventTimeEditsEnabled, rsvpOccurrences: config.api.providerRsvpEditsEnabled,
    availability: config.api.googleAvailabilityEnabled });
}
function readPolicy() {
  return JSON.stringify({ network: "guarded-dns-tls-redirect-v1", privateHosts: config.security.federationAllowPrivateHosts });
}
async function requestCollectionRead(adapter: CalendarAdapter, userID: string, accountID: string, link: ProviderCollection) {
  const provider = adapter.provider as SyncReadWorkAddress["provider"];
  const stream = provider === "caldav" ? "components" : link.supportsTasks && !link.supportsEvents ? "tasks" : "events";
  const configurationFingerprint = readConfiguration(provider, stream);
  if (provider === "microsoft" && stream === "events") await prepareGraphReadConfiguration({
    userID, accountID, calendarID: link.calendarID, sourceID: link.sourceID, configurationFingerprint,
  });
  return requestSyncReadWork({ userID, provider, accountID, sourceID: link.sourceID, stream,
    configurationFingerprint, policyFingerprint: readPolicy() });
}
async function executeSyncRead(workID: string, outerSignal: AbortSignal): Promise<WorkExecutionResult> {
  const claim = await claimSyncReadWork(workID);
  if (claim.kind !== "claimed") return { kind: "skipped", reason: claim.kind === "retired" ? "retired" : "not-eligible" };
  const capture = claim.capture, binding = capture.binding;
  const adapter = getAdapter(binding.provider);
  if (!adapter) throw new Error("Sync provider is unavailable.");
  const attempt = createReadAttempt(() => renewSyncReadWork(capture), { signal: outerSignal });
  const signal = attempt.signal;
  const execution: SyncReadWorkExecution = { capture, signal, progress: attempt.progress };
  const park = currentSyncWorkParking();
  try {
    return await attempt.run(() => withAccountBudgetScope(binding.provider, binding.userID, binding.accountID, async () => {
      signal.throwIfAborted();
      if (binding.configurationFingerprint !== readConfiguration(binding.provider, binding.stream) || binding.policyFingerprint !== readPolicy()) {
        if (binding.source) {
          const link = (await getUserExternalCalendars(binding.provider, binding.userID, binding.accountID)).find(value => value.sourceID === binding.source!.id);
          if (link) await requestCollectionRead(adapter, binding.userID, binding.accountID, link);
        } else await requestSyncReadWork({ ...binding, configurationFingerprint: readConfiguration(binding.provider, binding.stream), policyFingerprint: readPolicy() });
        return { kind: "skipped", reason: "retired" };
      }
      if (binding.stream === "discovery") {
        // Profile-label HTTP is inside this same global account permit.
        const account = (await adapter.listAccounts(binding.userID, binding.accountID)).find(value => value.id === binding.accountID);
        if (!account) throw new Error("Connected account not found or not eligible for sync");
        const discovery = await discoverProviderAccount(adapter, binding.userID, account, execution);
        const collections: CollectionRead[] = [];
        for (const link of discovery.links) {
          signal.throwIfAborted();
          if (binding.provider === "caldav" && caldavHasRead(link.providerAccessRole) === false) continue;
          collections.push({ ...await requestCollectionRead(adapter, binding.userID, binding.accountID, link), sourceID: link.sourceID, name: link.name });
          attempt.progress();
        }
        signal.throwIfAborted();
        await ackSyncDiscoveryWork(execution);
        saveBounded(readReceipts, workID, { generation: capture.capturedGeneration, bindingToken: capture.bindingToken,
          changedCalendarIDs: discovery.changedCalendarIDs, discovery, collections });
        return { kind: "settled", changedCalendarIDs: discovery.changedCalendarIDs };
      }
      const link = (await getUserExternalCalendars(binding.provider, binding.userID, binding.accountID)).find(value => value.sourceID === binding.source?.id);
      if (!link) throw new SyncReadWorkChanged();
      const result = await syncProviderCollection(adapter, binding.userID, { id: binding.accountID, label: binding.accountID }, link, execution);
      // Access was lost after the claim. The next claim retires this work.
      if (result.kind === "read-unavailable") throw new SyncReadWorkChanged();
      if (result.kind === "optional-unavailable") {
        const retryAtMs = Date.now() + 15_000;
        if (!await deferSyncReadWork(capture, retryAtMs, { reason: "optional-unavailable" })) return { kind: "skipped", reason: "lost-lease" };
        saveBounded(readReceipts, workID, { generation: capture.capturedGeneration,
          bindingToken: capture.bindingToken, changedCalendarIDs: result.changedCalendarIDs, optionalUnavailable: true });
        return { kind: "deferred", retryAtMs, changedCalendarIDs: result.changedCalendarIDs };
      }
      saveBounded(readReceipts, workID, { generation: capture.capturedGeneration, bindingToken: capture.bindingToken,
        changedCalendarIDs: result.changedCalendarIDs });
      return { kind: "settled", changedCalendarIDs: result.changedCalendarIDs };
    }, { signal, purpose: binding.stream === "discovery" ? "discovery" : "pull", onProgress: attempt.progress,
      park: park && (async retryAtMs => {
        if (!await postponeSyncReadWork(capture, retryAtMs)) throw new Error("Sync read lease lost before budget wait.");
        signal.throwIfAborted();
        const resume = attempt.pause();
        try { await park(retryAtMs, signal); }
        finally { resume(); }
        signal.throwIfAborted();
        if (!await renewSyncReadWork(capture)) throw new Error("Sync read source or lease changed during budget wait.");
        attempt.progress();
      }),
    }));
  } catch (error) {
    // A calendar answering 429 with Retry-After asked for that wait, up to the
    // provider wait limit: it is kept like a budget wait, which no press
    // passes, and told as such. The coordinator holds the read in memory
    // until this time, so the limit applies here and not only to the row.
    const asked = error instanceof ProviderEventWriteError && error.providerStatus === 429 &&
      error.retryAfterMs !== undefined && Number.isSafeInteger(error.retryAfterMs) && error.retryAfterMs > 0
      ? { retryAtMs: Date.now() + Math.min(PROVIDER_WAIT_LIMIT_MS, error.retryAfterMs) } : undefined;
    // A server that stops ends its reads with a deferral: no failure of the calendar.
    const deferral = providerDeferral(error) ?? providerDeferral(outerSignal.reason) ?? asked, retryAtMs = deferral?.retryAtMs ?? Date.now() + 15_000;
    // Before the row says "failure", so whoever reads that finds the error.
    if (!deferral) saveBounded(readFailures, workID, { generation: capture.capturedGeneration, bindingToken: capture.bindingToken, error });
    await deferSyncReadWork(capture, retryAtMs, { reason: deferral ? "budget" : "failure" });
    if (deferral) return { kind: "deferred", retryAtMs, changedCalendarIDs: [] };
    throw error;
  } finally { attempt.dispose(); }
}
/** Settles with the result of a read that covers the request, whoever ran it:
 * its receipt, or its failure while no later read has started or succeeded.
 * A request no read has answered is deferred, also when an older read failed
 * and its retry time still holds. A source that changed or can no longer be
 * read is SyncReadWorkChanged. */
export async function awaitReadGeneration(request: { workID: string; requestedGeneration: string }): Promise<ReadReceipt> {
  const before = await getSyncReadWorkStatus(request.workID);
  if (before?.retiredAt) throw new SyncReadWorkChanged();
  if (before?.lastDeferralKind === "optional-unavailable" && before.notBeforeEpochMs > Date.now())
    return { generation: request.requestedGeneration, bindingToken: before.bindingToken,
      changedCalendarIDs: [], optionalUnavailable: true } satisfies ReadReceipt;
  const result = await submitSyncWork({ family: "pull", id: request.workID });
  const status = await getSyncReadWorkStatus(request.workID), receipt = readReceipts.get(request.workID);
  if (status?.retiredAt) throw new SyncReadWorkChanged();
  if (status && receipt?.bindingToken === status.bindingToken && BigInt(receipt.generation) >= BigInt(request.requestedGeneration) &&
      (BigInt(status.completedGeneration) >= BigInt(request.requestedGeneration) || receipt.optionalUnavailable)) return receipt;
  const failure = readFailures.get(request.workID);
  if (status?.lastDeferralKind === "failure" && failure?.bindingToken === status.bindingToken &&
      BigInt(failure.generation) >= BigInt(request.requestedGeneration) &&
      BigInt(failure.generation) > BigInt(status.completedGeneration)) throw failure.error;
  if (result.kind === "deferred") throw new SyncWorkDeferred(result.retryAtMs);
  throw new SyncWorkDeferred(Math.max(Date.now() + 1000, status?.notBeforeEpochMs ?? 0, status?.leaseUntilEpochMs ?? 0));
}
/** The coordinator holds a read back for this long after it failed. */
const FAILED_READ_HOLD_MS = 1_000;
/** A read a person asked for waits out the coordinator's short hold after a
 * failed read, then answers with the result of the read that follows, instead
 * of "try again in a second" while the calendar is still broken. A read that
 * failed while this request waited for it (it asked for a later generation)
 * left the pause after a failure again: that pause ends once more, as at the
 * start of the request. A provider's wait or a running read is answered as
 * before. Beyond the request's own, at most two more reads are asked for: one
 * after the pause ends, one after the hold. */
async function awaitAskedRead(request: { workID: string; requestedGeneration: string }): Promise<ReadReceipt> {
  let pauseEnded = false;
  for (;;) {
    try { return await awaitReadGeneration(request); }
    catch (error) {
      if (!(error instanceof SyncWorkDeferred)) throw error;
      const wait = error.retryAtMs - Date.now();
      const status = await getSyncReadWorkStatus(request.workID);
      if (!status || (status.leaseUntilEpochMs ?? 0) > Date.now()) throw error;
      if (status.lastDeferralKind === "failure" && wait > FAILED_READ_HOLD_MS && !pauseEnded) {
        pauseEnded = true;
        await endSyncReadFailurePauses(status.binding);
        continue;
      }
      // A reconnect binds the row again, which clears its deferral kind while
      // the hold stays; a budget wait is never waited out.
      if (wait > FAILED_READ_HOLD_MS || (status.lastDeferralKind !== "failure" && status.lastDeferralKind !== null)) throw error;
      // The hold ends at a known time; the read after it is the answer.
      await new Promise(resolve => setTimeout(resolve, Math.max(0, wait)));
      return awaitReadGeneration(request);
    }
  }
}
async function syncProviderQueued(adapter: CalendarAdapter, userID: string, account: { id: string; label: string },
  report?: CalendarReadReport, asked = false) {
  const provider = adapter.provider as SyncReadWorkAddress["provider"];
  // A person who asks reads now, not after the pause that follows a failure.
  if (asked) await endSyncReadFailurePauses({ userID, provider, accountID: account.id });
  const read = asked ? awaitAskedRead : awaitReadGeneration;
  const receipt = await read(await requestSyncReadWork({ userID, provider, accountID: account.id,
    stream: "discovery", configurationFingerprint: readConfiguration(provider, "discovery"), policyFingerprint: readPolicy() }));
  if (!receipt.discovery || !receipt.collections) throw new Error("Sync discovery receipt is unavailable.");
  for (const link of receipt.discovery.links)
    if (provider === "caldav" && caldavHasRead(link.providerAccessRole) === false) report?.passedOver.push(link.name);
  const changed = [...receipt.changedCalendarIDs];
  changed.push(...await awaitCollectionReads(receipt.collections, async collection => {
    try {
      const result = await read(collection);
      if (report) report.read++;
      return result;
    } catch (error) {
      // Discovery passes over a calendar that it cannot read. One that became
      // unreadable or was removed since then is passed over as well.
      const failed = () => { report?.failed.push({ name: collection.name, error }); return error; };
      if (!(error instanceof SyncReadWorkChanged)) throw failed();
      const link = (await getUserExternalCalendars(provider, userID, account.id)).find(value => value.sourceID === collection.sourceID);
      if (link && caldavHasRead(link.providerAccessRole) !== false) throw failed();
      logger.info("sync.calendar.access_lost", { provider, userId: userID, accountId: account.id, sourceId: collection.sourceID });
      report?.lost.push(collection.name);
      return { changedCalendarIDs: [] };
    }
  }));
  if (receipt.discovery.eventCalendarDiscoveryError) throw receipt.discovery.eventCalendarDiscoveryError;
  return [...new Set(changed)];
}

/** The work of a service that is off stays stored and is not picked up. */
function offeredWork(family: SyncWorkFamily) {
  if (family === "pull") return offers("calendar") || offers("tasks");
  return offers(family === "task-delivery" ? "tasks" : "calendar");
}

export function initializeSyncEngine(families: readonly SyncWorkFamily[]) {
  initializeSyncWorkCoordinator({ families: families.filter(offeredWork), async execute(reference: SyncWorkReference, signal) {
    if (reference.family === "pull") return executeSyncRead(reference.id, signal);
    if (reference.family === "outlook-move") {
      const result = await executeOutlookMove(reference.id);
      return result ? { kind: "deferred", retryAtMs: result.retryAtMs, changedCalendarIDs: [] } : { kind: "settled", changedCalendarIDs: [] };
    }
    const row = reference.family === "event-delivery" ? await executeEventDeliveryAndNotify(reference.id) : await executeTaskDeliveryAndNotify(reference.id);
    // An unclaimed row comes back as stored; the coordinator holds it in memory
    // until this time, so it is read by the provider wait limit as well.
    const retryAtMs = row ? outboxDueAtMs(row) : 0;
    if (row && ["retry", "unconfirmed", "pending"].includes(row.status) && retryAtMs > Date.now())
      return { kind: "deferred", retryAtMs, changedCalendarIDs: [row.calendarID] };
    return { kind: "settled", changedCalendarIDs: row ? [row.calendarID] : [] };
  } });
}

async function syncProviderImpl(
  adapter: CalendarAdapter,
  userID: string,
  account: { id: string; label: string },
  report?: CalendarReadReport,
  /** Asked by a person, who is not kept waiting by an earlier failure. */
  asked = false,
) {
  const startedAt = performance.now();
  if (syncWorkCoordinatorEnabled()) return syncProviderQueued(adapter, userID, account, report, asked);
  const discovery = await discoverProviderAccount(adapter, userID, account);
  const changedCalendarIDs = [...discovery.changedCalendarIDs];
  for (const link of discovery.links) {
    let result;
    try { result = await syncProviderCollection(adapter, userID, account, link); }
    catch (error) {
      report?.failed.push({ name: link.name, error });
      throw error;
    }
    if (result.kind === "read-unavailable") report?.passedOver.push(link.name);
    else if (report) report.read++;
    changedCalendarIDs.push(...result.changedCalendarIDs);
  }
  // Tasks can commit independently, including their direct SSE invalidations,
  // while an unavailable Events resource remains a failed account/alert.
  if (discovery.eventCalendarDiscoveryError) throw discovery.eventCalendarDiscoveryError;
  logger.debug("sync.account.completed", {
    provider: adapter.provider,
    userId: userID,
    accountId: account.id,
    calendars: discovery.remoteCount,
    changedCalendars: changedCalendarIDs.length,
    durationMs: Math.round((performance.now() - startedAt) * 10) / 10,
  });
  return [...new Set(changedCalendarIDs)];
}

export async function syncProvider(...args: Parameters<typeof syncProviderImpl>) {
  return observeSyncRun(args[0].provider, () => syncProviderImpl(...args), (provider, outcome, seconds) => {
    recordSyncRun(provider, outcome, seconds);
    recordUsageSyncRun(args[1], provider, outcome);
  });
}

// Sync every connected account of every registered provider. listAccounts returns
// [] when the provider isn't connected, so unconnected providers are a clean no-op.
// When anything actually changed, the affected calendars' members get an SSE
// "external_sync" nudge — connected clients run a silent delta refresh, which is
// what makes provider changes land in the app without a manual pull-to-refresh.
// It names no calendar: a member of one may not see the others that changed.
export async function syncUser(
  userID: string,
  options: ProviderSyncOptions & {
    /** Filled in for a caller that tells the person what was read. */
    report?: CalendarReadReport;
  } = {},
) {
  if (!offeredWork("pull")) return [];
  const report = options.report ?? emptyCalendarReadReport();
  const changedCalendarIDs = await runProviderSyncs(
    Object.values(adapters),
    userID,
    options,
    {
      syncAccount: (adapter, owner, account) => syncProvider(adapter, owner, account, report, options.throwOnError === true),
      metadataOnly: syncWorkCoordinatorEnabled(),
      concurrent: syncWorkCoordinatorEnabled(),
      onFailure: failure => observeSyncFailure(failure, userID, {
        failure: recordExternalSyncFailure,
        deferred: recordSyncDeferral,
        log: (level, event, fields) => logger[level](event, fields),
      }),
    },
  );

  if (changedCalendarIDs.length > 0) {
    await notifyMembersOf(changedCalendarIDs, "external_sync", {});
  }
  // Every account is done and its calendars are saved. Only a person who asked
  // for this sync is told; a scheduled one goes on like discovery does.
  if (options.throwOnError && report.lost.length > 0) throw new CalendarReadAccessLost(report);
  return changedCalendarIDs;
}

export type CalendarEventWrite = Omit<EventWriteOperation, "external"> & {
  calendarIDs: string[];
};

export type EventDeliveryReceipt = {
  action: EventWriteOperation["action"];
  eventID: string;
  calendarID: string;
  provider: string;
  accountID: string;
  externalCalendarID: string;
  externalEventID?: string;
  status:
    | "not-attempted"
    | "completed"
    | "not-needed"
    | "conflict"
    | "not-written"
    | "unconfirmed";
};

/** Sanitized by the handler; individual delivery receipts do not imply
 * multi-target atomicity. Durable status is tracked separately in event_outbox. */
export class EventDeliveryError extends Error {
  constructor(
    readonly receipts: EventDeliveryReceipt[],
    readonly failure: Error,
  ) {
    super("Event provider delivery did not complete.");
    this.name = "EventDeliveryError";
  }
}

/** After a strict write preflight reports provider-conflict, re-observe every
 * NON-origin provider copy of the operation once, read-only, and pass each
 * observation through the same guarded DB ingestion as a pull. Only a proven
 * metadata-only change of a copy Musubi created can refresh its stored
 * validator; content, revision and fanout never change here. One shared
 * deadline bounds the whole loop. Every failure is swallowed: the caller always
 * rethrows the original conflict and the user's next attempt runs the
 * unchanged strict preflight. A missing copy is skipped, never unlinked. */
export async function refreshNonOriginEventCopies(operation: CalendarEventWrite, deadline: DeliveryAttemptOptions = {}) {
  const originCalendarID = operation.event.originCalendarID ?? null;
  try {
    await withDeliveryDeadline(async signal => {
      for (const calendarID of new Set(operation.calendarIDs)) {
        signal.throwIfAborted();
        if (originCalendarID === null || calendarID === originCalendarID) continue;
        try {
          const link = await getExternalLinkForCalendar(calendarID);
          if (!link || link.disabled || !link.supportsEvents) continue;
          const adapter = getAdapter(link.provider);
          if (!adapter?.readEvent) continue;
          const external = await getExternalEvent(link.provider, operation.event.id, link.externalCalendarID, calendarID);
          if (!external) continue;
          const observed = await adapter.readEvent(link.userID, link.accountID, link.externalCalendarID, external, signal);
          // Absence from a request-path read is not deletion evidence.
          if (!observed) continue;
          signal.throwIfAborted();
          const event = observed.event;
          const accessContext = (link.provider === "caldav" || ["google", "microsoft"].includes(link.provider) && link.providerAccessRole !== null)
            ? { provider: link.provider as "google" | "caldav" | "microsoft", linkID: link.id, revision: link.providerAccessRevision, userID: link.userID, accountID: link.accountID, externalCalendarID: link.externalCalendarID }
            : undefined;
          await upsertExternalEvent(
            link.provider, link.userID, calendarID, link.externalCalendarID, external.externalEventId,
            toEventValues(event, operation.event.color), observed.ref.etag ?? null, observed.ref.icalUid ?? event.icalUid ?? null, undefined,
            event.timeModel ? { timeModel: event.timeModel, externalSeriesID: event.externalSeriesID, originalStart: event.originalStart, isCanceled: event.isCanceled } : undefined,
            event.providerOccurrence, event.providerState, event.reminderTimeEvidence, event.sourceSeriesID, accessContext,
          );
        } catch (error) {
          if (signal.aborted) throw error;
          logger.warn("sync.event.non_origin_refresh_failed", {
            ...describeSyncWorkFailure(error, { phase: "execute", family: "event-delivery" }).fields,
            calendarId: calendarID,
          });
        }
      }
    }, deadline);
  } catch (error) {
    logger.warn("sync.event.non_origin_refresh_failed", describeSyncWorkFailure(error, { phase: "execute", family: "event-delivery" }).fields);
  }
}

/** Validate the ENTIRE operation before returning a delivery function. Handlers
 * call this before touching event/link rows, including before removed-copy deletes.
 * Mutating handlers pass a durable identity and store .outbox in their local
 * transaction. The transient form is for capability-only preflight and adapter
 * boundary probes; it must not be used to deliver a local API mutation.
 */
export async function prepareEventWrites(
  writes: CalendarEventWrite[],
  durable?: { actorID: string; mutationID: string },
) {
  const prepared: Array<{
    outboxID?: string;
    operation: CalendarEventWrite;
    calendarID: string;
    link: NonNullable<Awaited<ReturnType<typeof getExternalLinkForCalendar>>>;
    adapter: CalendarAdapter;
    external: Awaited<ReturnType<typeof getExternalEvent>> | null;
    receipt: EventDeliveryReceipt;
  }> = [];
  for (const write of writes) {
    // Legacy handlers provide a server-read previous snapshot. This narrows
    // payloads, but is NOT local CAS. Next-stage CAS supplies its actual patch.
    const operation = structuredClone(write);
    if (
      operation.action === "update" &&
      operation.patch === undefined &&
      operation.previous
    ) {
      operation.patch = diffEventContent(operation.previous, operation.event);
    }
    for (const calendarID of new Set(operation.calendarIDs)) {
      const link = await getExternalLinkForCalendar(calendarID);
      if (!link) continue;
      if (hasKnownEventTime(operation.event))
        throw new EventWriteError("event-write", "unsupported", "This event requires a time-model-aware provider write. No changes were saved.");
      if (!link.supportsEvents)
        throw new EventWriteError("event-write", "unsupported");
      const adapter = getAdapter(link.provider);
      if (!adapter?.assertEventWrite)
        throw new EventWriteError("event-write", "unknown");
      const external =
        operation.action === "create"
          ? null
          : await getExternalEvent(
              link.provider,
              operation.event.id,
              link.externalCalendarID,
              calendarID,
            );
      if (operation.action === "update" && external)
        requireEventPatch(operation.patch);
      try {
        await withDeliveryDeadline(signal => adapter.assertEventWrite!(
          link.userID,
          link.accountID,
          link.externalCalendarID,
          {
            ...operation,
            external: external ?? undefined,
            signal,
          },
        ));
      } catch (error) {
        if (error instanceof ProviderEventWriteError && error.code === "provider-conflict" && operation.action !== "create")
          await refreshNonOriginEventCopies(operation);
        if (
          error instanceof EventWriteError ||
          error instanceof ProviderAuthError ||
          error instanceof ProviderEventWriteError
        )
          throw error;
        // Keep the public fail-closed response, but retain a bounded cause for
        // support diagnosis. Never log the event, account, URL or raw error.
        logger.warn("sync.event.preflight_failed", {
          ...describeSyncWorkFailure(error, { phase: "execute", family: "event-delivery" }).fields,
          provider: adapter.provider,
          action: operation.action,
        });
        // No event has been admitted by this preflight. The deadline may
        // follow read-only HTTP; callers retain any earlier calendar commit.
        // Every other failure stays the fail-closed refusal.
        throw eventWritePending(error) ?? new EventWriteError("event-write", "unknown");
      }
      prepared.push({
        operation,
        calendarID,
        link,
        adapter,
        external,
        receipt: {
          action: operation.action,
          eventID: operation.event.id,
          calendarID,
          provider: link.provider,
          accountID: link.accountID,
          externalCalendarID: link.externalCalendarID,
          externalEventID: external?.externalEventId,
          status: "not-attempted",
        },
      });
    }
  }
  const outbox: EventOutboxIntent[] = [];
  if (durable) {
    for (const item of prepared) {
      const { operation, link, external, calendarID } = item;
      if (
        operation.action === "update" &&
        !Object.keys(operation.patch ?? {}).length
      )
        continue;
      item.outboxID = randomUUID();
      outbox.push({
        id: item.outboxID,
        ...durable,
        position: outbox.length,
        eventID: operation.event.id,
        calendarID,
        externalCalendarLinkID: link.id,
        provider: link.provider,
        userID: link.userID,
        accountID: link.accountID,
        externalCalendarID: link.externalCalendarID,
        externalEventID: external?.externalEventId ?? null,
        expectedEtag: external?.etag ?? null,
        icalUid: external?.icalUid ?? null,
        action: operation.action,
        payload: {
          event: operation.event,
          patch: operation.patch,
          scopeEditValidated: operation.scopeEditValidated,
          createIdentityVersion: 1,
          providerProjection: item.adapter.projectEvent?.(operation.event),
        },
      });
    }
  }
  let failure: EventDeliveryError | undefined;
  const deliver = async (
    onlyAction?: EventWriteOperation["action"],
    committedRevision?: number | ReadonlyMap<string, number>,
  ) => {
    if (failure) throw failure;
    for (const item of prepared) {
      const { outboxID, operation, calendarID, adapter, receipt } = item;
      let { link, external } = item;
      let acceptedRevision =
        typeof committedRevision === "number"
          ? committedRevision
          : committedRevision?.get(operation.event.id);
      const { action } = operation;
      let event = operation.event;
      if (onlyAction && action !== onlyAction) continue;
      // A closure is single-attempt; calling it again cannot retry a conflict
      // or re-send completed creates/deletes. Reconciliation is a new request.
      if (receipt.status !== "not-attempted") continue;
      try {
        if (durable) {
          if (!outboxID) {
            receipt.status =
              action === "update" && external ? "completed" : "not-needed";
            continue;
          }
          let stored: Awaited<ReturnType<typeof getEventOutboxRow>> | undefined;
          if (syncWorkCoordinatorEnabled()) {
            await submitSyncWork({ family: "event-delivery", id: outboxID });
            stored = await getEventOutboxRow(outboxID);
          } else stored = await deliverEventOutbox(outboxID, getAdapter);
          if (stored?.resultRef) receipt.externalEventID = stored.resultRef.externalEventId;
          if (stored?.status === "completed" || stored?.status === "not-needed") {
            receipt.status = stored.status;
            continue;
          }
          throw new ProviderEventWriteError(
            stored?.status === "conflict" ? "provider-conflict" : "provider-write-failed",
            stored?.uncertain || !stored || ["attempting", "pending", "retry", "unconfirmed"].includes(stored.status)
              ? "unconfirmed" : "not-written",
          );
        }
        if (action === "create") {
          const external = await adapter.pushCreate(
            link.userID,
            link.accountID,
            link.externalCalendarID,
            event,
          );
          receipt.externalEventID = external.externalEventId;
          const accepted = await importExternalEvent(
            link.provider,
            event.id,
            calendarID,
            link.externalCalendarID,
            external.externalEventId,
            external.etag ?? null,
            external.icalUid ?? null,
            acceptedRevision,
          );
          if (!accepted)
            throw new ProviderEventWriteError(
              "provider-write-failed",
              "unconfirmed",
            );
        } else {
          if (!external) {
            receipt.status = "not-needed";
            continue;
          }
          if (action === "update") {
            const result = await adapter.pushUpdate(
              link.userID,
              link.accountID,
              link.externalCalendarID,
              external.externalEventId,
              event,
              external,
              operation.patch,
            );
            if (result) {
              const accepted = await setExternalEventSyncData(
                link.provider,
                event.id,
                link.externalCalendarID,
                {
                  etag: result.etag ?? null,
                  icalUid: result.icalUid ?? external.icalUid ?? null,
                },
                calendarID,
                acceptedRevision === undefined
                  ? undefined
                  : {
                      revision: acceptedRevision,
                      etag: external.etag,
                      externalEventID: external.externalEventId,
                    },
              );
              if (!accepted)
                throw new ProviderEventWriteError(
                  "provider-write-failed",
                  "unconfirmed",
                );
            }
          } else {
            await adapter.pushDelete(
              link.userID,
              link.accountID,
              link.externalCalendarID,
              external.externalEventId,
              external,
            );
          }
        }
        receipt.status = "completed";
      } catch (e) {
        receipt.status =
          e instanceof ProviderEventWriteError
            ? e.code === "provider-conflict"
              ? "conflict"
              : e.outcome
            : "unconfirmed";
        recordExternalSyncFailure("push", link.provider);
        logger.error("sync.push.failed", {
          action,
          provider: link.provider,
          userId: link.userID,
          accountId: link.accountID,
          calendarId: calendarID,
          eventId: event.id,
          error: e,
        });
        failure = new EventDeliveryError(
          prepared.map(({ receipt }) => ({ ...receipt })),
          e instanceof Error
            ? e
            : new Error("Unknown provider delivery failure"),
        );
        throw failure;
      }
    }
    return prepared.map(({ receipt }) => ({ ...receipt }));
  };
  return Object.assign(deliver, { outbox });
}

export async function pushTaskToCalendar(
  task: Task,
  action: "create" | "update" | "delete",
) {
  const link = await getExternalLinkForCalendar(task.calendarID);
  if (!link?.supportsTasks) return;
  const adapter = getAdapter(link.provider);
  if (
    !adapter?.pushTaskCreate ||
    !adapter.pushTaskUpdate ||
    !adapter.pushTaskDelete
  )
    return;

  const accessContext = link.provider === "caldav" ? { provider: "caldav" as const, linkID: link.id, revision: link.providerAccessRevision, userID: link.userID, accountID: link.accountID, externalCalendarID: link.externalCalendarID } : undefined;
  const scope = { sourceID: link.id, accountID: link.accountID, providerAccessRevision: link.providerAccessRevision };
  const beforeMutation = async () => { if (accessContext) await assertExternalTaskPush(task, accessContext); };
  try {
    await beforeMutation();
    const external = await getExternalTask(
      link.provider,
      task.id,
      link.externalCalendarID,
      task.calendarID,
      scope,
    );
    if (action === "delete") {
      if (!external) return;
      await adapter.pushTaskDelete(
        link.userID,
        link.accountID,
        link.externalCalendarID,
        external.externalTaskId,
        { ...external, beforeMutation },
      );
      return;
    }

    if (!external) {
      const created = await adapter.pushTaskCreate(
        link.userID,
        link.accountID,
        link.externalCalendarID,
        task,
        beforeMutation,
      );
      await beforeMutation();
      await importExternalTask(
        link.provider,
        task.id,
        task.calendarID,
        link.externalCalendarID,
        created.externalTaskId,
        created.etag ?? null,
        created.icalUid ?? null,
        accessContext ? { task, context: accessContext } : undefined,
      );
      return;
    }

    const result = await adapter.pushTaskUpdate(
      link.userID,
      link.accountID,
      link.externalCalendarID,
      external.externalTaskId,
      task,
      { ...external, beforeMutation },
    );
    if (result) {
      await beforeMutation();
      await setExternalTaskSyncData(
        link.provider,
        task.id,
        link.externalCalendarID,
        {
          etag: result.etag ?? null,
          icalUid: result.icalUid ?? external.icalUid ?? null,
        },
        accessContext ? { task, context: accessContext } : undefined,
        task.calendarID,
        scope,
      );
    }
  } catch (error) {
    recordExternalSyncFailure("push", link.provider);
    logger.error("sync.task.push.failed", {
      action,
      provider: link.provider,
      userId: link.userID,
      accountId: link.accountID,
      calendarId: task.calendarID,
      taskId: task.id,
      error,
    });
  }
}
