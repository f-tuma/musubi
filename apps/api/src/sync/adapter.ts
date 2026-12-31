import type { GoogleNativeReadEvidence, GoogleNativeDeleteReadEvidence, GoogleNativeCreateReadEvidence, GoogleProviderPorts, GoogleDeleteProviderPorts, GoogleCreateProviderPorts } from "@musubi/provider-google";
import type { GoogleTaskProviderPorts, GoogleNativeTaskReadEvidence } from "@musubi/provider-google";
import type { GoogleTaskDeleteProviderPorts } from "@musubi/provider-google";
import type { GoogleTaskCreateProviderPorts } from "@musubi/provider-google";
import type { MicrosoftCreateProviderPorts, MicrosoftNativeCreateReadEvidence, MicrosoftDeleteProviderPorts, MicrosoftNativeDeleteReadEvidence } from "@musubi/provider-microsoft";
import type { CaldavCreateProviderPorts, CaldavNativeCreateReadEvidence, CaldavDeleteProviderPorts, CaldavNativeDeleteReadEvidence } from "@musubi/provider-caldav";
import type { CaldavPersonalContentOperation } from "./caldav_personal_content";
import type { NativeWritePlanV1 } from "@musubi/sync-codec";
import type { CaldavAlarmContext, CaldavAlarmIntent } from "@musubi/db";
import type { CaldavAlarmEvidence } from "./adapters/caldav_alarms";
import type { googleReminderInstanceTransport } from "./adapters/google_reminder_instance";
import type { GraphSeriesFamily } from "./adapters/microsoft_series_family";
import type { GoogleRsvpEvidence, GoogleRsvpResponse, GoogleRsvpOccurrence } from "./adapters/google_rsvp";
import type { GoogleOccurrenceIntent } from "@musubi/db";
import type { GoogleOccurrenceEvidence, GoogleSeriesEvidence } from "./adapters/google_occurrence";
import type { CaldavSeriesSplit, CaldavSeriesDeletion, CaldavSeriesIntent, CaldavSeriesEvidence, CaldavSeriesWrite, CaldavSeriesResolutionEvidence } from "./adapters/caldav_series";
import type { GoogleReminderWrite, ProviderEventState, Event, Task, TaskStatus, ProviderSettingTimeEvidence, EventTimeModel, OccurrenceStart, SyncCoverage } from "@musubi/types";
import type { EventContentPatch } from "@musubi/db";

// A calendar event reduced to what Musubi stores, provider-agnostic.
// Adapters translate their own format (Google JSON / Graph JSON / iCal) <-> this.
export type { NormalizedEvent } from "@musubi/sync-runtime";
import type { NormalizedEvent } from "@musubi/sync-runtime";

export type NormalizedTask = {
  externalId: string;
  deleted?: boolean;
  status: TaskStatus;
  title: string;
  description: string | null;
  start: Date | null;
  due: Date | null;
  isAllDay: boolean;
  completedAt: Date | null;
  percentComplete: number;
  priority: number;
  recurrence: string | null;
  relatedTo: string | null;
  sequence: number;
  url: string | null;
  etag?: string | null;
  icalUid?: string | null;
};

export type NormalizedChange =
  | { kind: "event"; data: NormalizedEvent }
  | { kind: "event-resource"; externalId: string; events: NormalizedEvent[] }
  | {
      kind: "event-absence";
      externalId: string;
      reason: "window-removal";
      /** Window absence alone never authorizes a host tombstone or fanout. */
      deletionEvidence?: {
        kind: "scoped-native-absence";
        responseStatus: 404;
        readAuthorityVerified: true;
        nativeReadProfile: "graph-event-double-404-calendar-v1";
      };
    }
  | { kind: "task"; data: NormalizedTask };

/** What a calendar holds of one event or resource, as a pull would store it. */
export type CalendarEventVersion = {
  change: Extract<NormalizedChange, { kind: "event" | "event-resource" }>;
  /** The occurrence is what its series says: it needs no exception of its own. */
  followsSeries?: boolean;
};

export type { ExternalEventRef } from "@musubi/sync-runtime";
import type { ExternalEventRef } from "@musubi/sync-runtime";

/** Identity of one persisted create intent, never a new ID on retry.
 * `proveAbsence`: null is returned only when the calendar itself answers this
 * account and still has no such event; a single miss is not enough. */
export type EventCreateIdentity = { operationID: string; signal?: AbortSignal; proveAbsence?: boolean };
export type { CreatedEventEvidence } from "@musubi/sync-runtime";
import type { CreatedEventEvidence } from "@musubi/sync-runtime";

export type ExternalTaskRef = {
  beforeMutation?: () => Promise<void>;
  externalTaskId: string;
  etag?: string | null;
  icalUid?: string | null;
};

/** Provider-owned writable fields only, with dates encoded as JSON strings. */
export type TaskProjection = Record<string, unknown>;
/** `task`: the read in the shape a pull applies, from a direct read. */
export type TaskReadEvidence = { ref: ExternalTaskRef; projection: TaskProjection; task?: NormalizedTask };
export type TaskPreparedWrite = import("@musubi/db").TaskPreparedDestination & { action: "create" | "update" | "delete" };
export type TaskWriteOperation = {
  action: "create" | "update" | "delete";
  task: Task;
  external?: ExternalTaskRef;
  projection?: TaskProjection;
  signal?: AbortSignal;
  secondary?: boolean;
  /** The pinned v1 plan the update will apply, so preflight runs that exact write. */
  nativePlan?: NativeWritePlanV1;
};

/** Ephemeral bridge context for the selected admitted provider slice. Never persisted. */
export type { AcceptedEventUpdateContext } from "@musubi/sync-runtime";
import type { AcceptedEventUpdateContext } from "@musubi/sync-runtime";

export type EventWriteOperation = {
  acceptedUpdate?: AcceptedEventUpdateContext;
  nativePlan?: NativeWritePlanV1;
  signal?: AbortSignal;
  action: "create" | "update" | "delete";
  event: Event;
  previous?: Event;
  // Server-computed actual content diff; never a client full snapshot. Missing
  // is not an empty diff. CAS callers supply the committed transaction's patch.
  patch?: EventContentPatch;
  external?: ExternalEventRef;
  // Server-only: the handler validated the complete request intent and its ACLs.
  scopeEditValidated?: boolean;
};

export type ExternalCalendarInfo = {
  externalId: string;
  providerDefaultCalendar?: boolean | null;
  name: string;
  color: string;
  supportsEvents?: boolean;
  supportsTasks?: boolean;
  // Provider says the user can't write (holidays, subscribed calendars, …) →
  // mirror becomes read-only even for its owner.
  readOnly?: boolean;
  caldavAccess?: { read: boolean | null; readFreeBusy: boolean | null };
  microsoftAccess?: { canEdit: boolean | null; canViewPrivateItems: boolean | null };
  googleAccessRole?: "owner" | "writer" | "reader" | "writerWithoutPrivateAccess" | "unknown";
};

export type CalendarDiscoveryResult = {
  availabilityCalendars?: { externalId: string; name: string }[];
  calendars: ExternalCalendarInfo[];
  // False means optional task-list discovery was omitted or failed. Its absent
  // mirrors are not evidence of deletion and must not be fetched or swept.
  taskListsComplete: boolean;
} & ({ eventCalendarsComplete?: true; eventCalendarDiscoveryError?: never } | {
  // Unavailable Events are neither an empty inventory nor permission to pull
  // stored mirrors. The account remains failed after independent Tasks apply.
  eventCalendarsComplete: false;
  eventCalendarDiscoveryError: Error;
});

export type FetchChangesResult = {
  changes: NormalizedChange[];
  nextCursor: string | null;
  /** A window is never complete collection inventory, including on restart. */
  coverage?: SyncCoverage;
  reset?: boolean; // Complete collection inventory only; a bounded window must never set this.
  cursorRestarted?: boolean; // Diagnostic: a fresh cursor/window is distinct from an inventory reset.
};

// Everything provider-specific lives behind this. The generic core (sync engine)
// never talks to Google/Graph/CalDAV directly — only through an adapter.
/** Narrow optional native delivery registration. Product normalization stays
 * at this host boundary; the shared runtime sees native DTOs only. */
export type GooglePersonalContentV1Bridge = {
  ports: Omit<GoogleProviderPorts, "beforeMutation">;
  normalizeObservation(read: GoogleNativeReadEvidence): CreatedEventEvidence | null;
};

export type GoogleTaskUpdateV1Bridge = {
  ports: Omit<GoogleTaskProviderPorts, "beforeMutation" | "onAcceptedResponse">;
  normalizeObservation(read: GoogleNativeTaskReadEvidence): TaskReadEvidence | null;
};
export type GoogleTaskDeleteV1Bridge = {
  ports: Omit<GoogleTaskDeleteProviderPorts, "beforeMutation" | "onDeleteResponse">;
  normalizeObservation(read: GoogleNativeTaskReadEvidence): TaskReadEvidence | null;
};
export type GoogleTaskCreateV1Bridge = {
  ports: Omit<GoogleTaskCreateProviderPorts, "beforeMutation" | "onAcceptedResponse" | "onResponseAddress">;
  normalizeObservation(read: GoogleNativeTaskReadEvidence): TaskReadEvidence | null;
};

export type GooglePersonalDeleteV1Bridge = {
  ports: Omit<GoogleDeleteProviderPorts, "beforeMutation">;
  normalizeObservation(read: GoogleNativeDeleteReadEvidence): CreatedEventEvidence | null;
};

export type GooglePersonalCreateV1Bridge = {
  ports: Omit<GoogleCreateProviderPorts, "beforeMutation">;
  normalizeObservation(read: GoogleNativeCreateReadEvidence): CreatedEventEvidence | null;
};

export type MicrosoftPersonalDeleteV1Bridge = {
  ports: Omit<MicrosoftDeleteProviderPorts, "beforeMutation">;
  normalizeObservation(read: MicrosoftNativeDeleteReadEvidence): CreatedEventEvidence | null;
};

export type MicrosoftPersonalCreateV1Bridge = {
  ports: Omit<MicrosoftCreateProviderPorts, "beforeMutation">;
  normalizeObservation(read: MicrosoftNativeCreateReadEvidence): CreatedEventEvidence | null;
};

export type CaldavPersonalCreateV1Bridge = {
  ports: Omit<CaldavCreateProviderPorts, "beforeMutation">;
  normalizeObservation(read: CaldavNativeCreateReadEvidence): CreatedEventEvidence | null;
};

export type CaldavPersonalDeleteV1Bridge = {
  ports: Omit<CaldavDeleteProviderPorts, "beforeMutation">;
  normalizeObservation(read: CaldavNativeDeleteReadEvidence): CreatedEventEvidence | null;
};

export type CalendarAdapter = {
  googleTaskCreateV1?(userID: string, accountID: string,
    capture: Pick<AcceptedEventUpdateContext, "connectionId" | "connectionGeneration">): GoogleTaskCreateV1Bridge;
  googleTaskDeleteV1?(userID: string, accountID: string,
    capture: Pick<AcceptedEventUpdateContext, "connectionId" | "connectionGeneration">): GoogleTaskDeleteV1Bridge;
  googleTaskUpdateV1?(userID: string, accountID: string,
    capture: Pick<AcceptedEventUpdateContext, "connectionId" | "connectionGeneration">): GoogleTaskUpdateV1Bridge;
  caldavPersonalCreateV1?(userID: string, accountID: string,
    capture: Pick<AcceptedEventUpdateContext, "connectionId" | "connectionGeneration">): CaldavPersonalCreateV1Bridge;
  microsoftPersonalCreateV1?(userID: string, accountID: string,
    capture: Pick<AcceptedEventUpdateContext, "connectionId" | "connectionGeneration">): MicrosoftPersonalCreateV1Bridge;
  caldavPersonalDeleteV1?(userID: string, accountID: string,
    capture: Pick<AcceptedEventUpdateContext, "connectionId" | "connectionGeneration">): CaldavPersonalDeleteV1Bridge;
  microsoftPersonalDeleteV1?(userID: string, accountID: string,
    capture: Pick<AcceptedEventUpdateContext, "connectionId" | "connectionGeneration">): MicrosoftPersonalDeleteV1Bridge;
  googlePersonalCreateV1?(userID: string, accountID: string,
    capture: Pick<AcceptedEventUpdateContext, "connectionId" | "connectionGeneration">): GooglePersonalCreateV1Bridge;
  googlePersonalDeleteV1?(userID: string, accountID: string,
    capture: Pick<AcceptedEventUpdateContext, "connectionId" | "connectionGeneration">): GooglePersonalDeleteV1Bridge;
  googlePersonalContentV1?(userID: string, accountID: string,
    capture: Pick<AcceptedEventUpdateContext, "connectionId" | "connectionGeneration">): GooglePersonalContentV1Bridge;
  caldavOrganizer?: ReturnType<typeof import("./adapters/caldav_organizer_delivery").caldavOrganizerTransport>;
  observeGraphSeriesContent?: (context: import("@musubi/db").GraphMeetingContext, signal?: AbortSignal) => ReturnType<typeof import("./adapters/microsoft_series_content").observeGraphSeriesContent>;
  prepareGraphSeriesContent?: (context: import("@musubi/db").GraphMeetingContext, request: import("@musubi/types").MicrosoftRecurringContentRequest, signal?: AbortSignal) => Promise<import("@musubi/db").GraphOccurrenceContent>;
  observeGraphOccurrenceContent?: (context: import("@musubi/db").GraphMeetingContext, signal?: AbortSignal) => ReturnType<typeof import("./adapters/microsoft_occurrence_content").observeGraphOccurrenceContent>;
  prepareGraphOccurrenceContent?: (context: import("@musubi/db").GraphMeetingContext, request: import("@musubi/types").MicrosoftOccurrenceContentRequest, signal?: AbortSignal) => Promise<import("@musubi/db").GraphOccurrenceContent>;
  updateGraphOccurrenceContent?: (saved: import("@musubi/db").GraphOccurrenceContent, mark: () => Promise<void>, accepted: () => Promise<void>, signal?: AbortSignal) => ReturnType<typeof import("./adapters/microsoft_occurrence_content").updateGraphOccurrenceContent>;
  observeGraphMeetingCancellation?: (context: import("@musubi/db").GraphMeetingContext, signal?: AbortSignal) => ReturnType<typeof import("./adapters/microsoft_meeting_cancel").observeGraphMeetingCancellation>;
  prepareGraphMeetingCancellation?: (context: import("@musubi/db").GraphMeetingContext, request: import("@musubi/types").MicrosoftSeriesCancellationRequest, signal?: AbortSignal) => Promise<import("@musubi/db").GraphMeetingCancellation>;
  cancelGraphMeeting?: (saved: import("@musubi/db").GraphMeetingCancellation, mark: () => Promise<void>, accepted: () => Promise<void>, signal?: AbortSignal) => Promise<import("@musubi/db").GraphFamilyObservation | null>;
  microsoftOrganizer?: ReturnType<typeof import("./adapters/microsoft_organizer").microsoftOrganizerTransport>;
  organizer?: ReturnType<typeof import("./adapters/google_organizer_delivery").googleOrganizerTransport>;
  provider: string;
  readCaldavAlarm?(context: CaldavAlarmContext, signal?: AbortSignal): Promise<CaldavAlarmEvidence>;
  writeCaldavAlarm?(intent: CaldavAlarmIntent, signal?: AbortSignal, beforeMutation?: () => Promise<void>): Promise<CaldavAlarmEvidence>;
  createGraphFamily?(userID: string, accountID: string, calendarID: string, event: Event, identity: EventCreateIdentity, state: { uncertain: boolean; beforeWrite: () => Promise<void> }): Promise<GraphSeriesFamily>;
  readGraphCreateAdoption?(user: string, account: string, calendar: string, event: Event, identity: EventCreateIdentity): Promise<GraphSeriesFamily | null>;
  prepareGraphDeletion?(context: import("@musubi/db").GraphFamilyContext, request: unknown, signal?: AbortSignal): Promise<import("@musubi/db").GraphSeriesDeletionPrepared>;
  deleteGraphSeries?(saved: import("@musubi/db").GraphSeriesDeletionPrepared, reconciling: boolean, beforeWrite: () => Promise<void>, signal?: AbortSignal, contentRemoved?: true): Promise<import("@musubi/db").GraphFamilyObservation | null>;
  readGraphFamily?(userID: string, accountID: string, calendarID: string, template: Event, ref: ExternalEventRef, signal?: AbortSignal): Promise<GraphSeriesFamily | null>;
  readMicrosoftRsvp?(user: string, account: string, calendar: string, ref: ExternalEventRef, response: import("@musubi/types").ProviderRsvpEdit["response"], signal?: AbortSignal, occurrence?: import("@musubi/types").GraphRsvpOccurrence, series?: boolean): Promise<import("./adapters/microsoft_rsvp").MicrosoftRsvpEvidence>;
  writeMicrosoftRsvp?(user: string, account: string, calendar: string, evidence: import("./adapters/microsoft_rsvp").MicrosoftRsvpEvidence, dispatched: boolean, signal: AbortSignal, beforeDispatch: () => Promise<void>, accepted: () => Promise<void>): Promise<Awaited<ReturnType<Awaited<ReturnType<typeof import("./adapters/microsoft_rsvp_delivery").graphRsvpSession>>["write"]>>>;
  readCaldavRsvp?(user: string, account: string, calendar: string, ref: ExternalEventRef, response: import("./adapters/caldav_rsvp").CaldavRsvpResponse, signal?: AbortSignal): Promise<import("./adapters/caldav_rsvp").CaldavRsvpEvidence>;
  writeCaldavRsvp?(user: string, account: string, calendar: string, evidence: import("./adapters/caldav_rsvp").CaldavRsvpEvidence, signal?: AbortSignal, beforeWrite?: () => Promise<void>, readOnly?: boolean): Promise<{ etag: string; recovered: boolean; notificationDelivery: "unknown"; confirmation: import("@musubi/types").CaldavRsvpConfirmation }>;
  readRsvp?(user: string, account: string, calendar: string, ref: ExternalEventRef, response: GoogleRsvpResponse, signal?: AbortSignal, occurrence?: GoogleRsvpOccurrence): Promise<GoogleRsvpEvidence>;
  readRsvpResolution?(user: string, account: string, calendar: string, ref: ExternalEventRef, response: GoogleRsvpResponse, signal?: AbortSignal, occurrence?: GoogleRsvpOccurrence): Promise<GoogleRsvpEvidence>;
  writeRsvp?(user: string, account: string, calendar: string, evidence: GoogleRsvpEvidence, policy: { sendUpdates: "all"; observeOnly?: boolean }, signal?: AbortSignal, beforeWrite?: () => Promise<void>): Promise<{ etag: string; recovered: boolean; notificationDelivery: "unknown" }>;
  readCaldavSeries?(user: string, account: string, calendar: string, intent: CaldavSeriesIntent, signal?: AbortSignal, operation?: CaldavPersonalContentOperation): Promise<CaldavSeriesEvidence>;
  readCaldavSeriesDeletionResolution?(user: string, account: string, calendar: string, intent: CaldavSeriesIntent, before: string, signal?: AbortSignal): Promise<CaldavSeriesResolutionEvidence>;
  readCaldavSeriesResolution?(user: string, account: string, calendar: string, intent: CaldavSeriesIntent, before: string, signal?: AbortSignal, targetEventID?: string | null, operation?: CaldavPersonalContentOperation): Promise<CaldavSeriesResolutionEvidence>;
  readCaldavSeriesForDelete?(user: string, account: string, calendar: string, intent: CaldavSeriesIntent, signal?: AbortSignal): Promise<CaldavSeriesEvidence>;
  deleteCaldavSeries?(user: string, account: string, calendar: string, intent: CaldavSeriesDeletion, signal?: AbortSignal, beforeMutation?: () => Promise<void>): Promise<ExternalEventRef>;
  readCaldavSplitFuture?(user: string, account: string, calendar: string, intent: CaldavSeriesSplit, signal?: AbortSignal): Promise<CaldavSeriesEvidence | null>;
  assertCaldavSplitCreation?(user: string, account: string, calendar: string, intent: CaldavSeriesSplit, signal?: AbortSignal): Promise<void>;
  writeCaldavSplitSource?(user: string, account: string, calendar: string, intent: CaldavSeriesSplit, signal?: AbortSignal, beforeMutation?: () => Promise<void>): Promise<CaldavSeriesEvidence>;
  createCaldavSeries?(user: string, account: string, calendar: string, intent: CaldavSeriesSplit, signal?: AbortSignal, beforeMutation?: () => Promise<void>): Promise<CaldavSeriesEvidence>;
  writeCaldavSeries?(user: string, account: string, calendar: string, intent: CaldavSeriesWrite, signal?: AbortSignal, beforeMutation?: () => Promise<void>): Promise<CaldavSeriesEvidence>;
  readSeries?(user: string, account: string, calendar: string, intent: Pick<GoogleOccurrenceIntent, "master" | "masterExternalID" | "masterEtag">, signal?: AbortSignal): Promise<GoogleSeriesEvidence>;
  readOccurrence?(user: string, account: string, calendar: string, intent: GoogleOccurrenceIntent, ref?: ExternalEventRef, signal?: AbortSignal): Promise<GoogleOccurrenceEvidence>;
  recoverOccurrence?(user: string, account: string, calendar: string, intent: GoogleOccurrenceIntent, ref: ExternalEventRef, signal?: AbortSignal): Promise<GoogleOccurrenceEvidence>;
  writeOccurrence?(user: string, account: string, calendar: string, intent: GoogleOccurrenceIntent, event: Event, ref: ExternalEventRef, signal?: AbortSignal): Promise<GoogleOccurrenceEvidence>;
  reminderInstance?: ReturnType<typeof googleReminderInstanceTransport>;
  readReminderState?(userID: string, accountID: string, calendarID: string, ref: ExternalEventRef, signal?: AbortSignal): Promise<{ ref: ExternalEventRef; state: ProviderEventState; event: NormalizedEvent } | null>;
  writeReminders?(userID: string, accountID: string, calendarID: string, ref: ExternalEventRef, reminders: GoogleReminderWrite, signal?: AbortSignal, beforeWrite?: () => Promise<void>): Promise<{ ref: ExternalEventRef; state: ProviderEventState; event: NormalizedEvent }>;
  projectEvent?(event: Event): Pick<NormalizedEvent, "title" | "start" | "end" | "isAllDay" | "description" | "location" | "recurrence">;

  // Connected accounts for this provider (id = Better Auth account.accountId for
  // OAuth / caldav_accounts.id for CalDAV; label = human name e.g. email/username).
  // Empty = provider not connected.
  listAccounts(
    userID: string,
    accountId?: string,
    options?: { metadataOnly?: boolean },
  ): Promise<{ id: string; label: string }[]>;

  // Which calendars can this account sync?
  listCalendars(
    userID: string,
    accountId: string,
  ): Promise<CalendarDiscoveryResult>;

  // Pull changes since `cursor` (null = full sync). Adapter paginates internally
  // and returns the complete change set + the new cursor to persist.
  fetchChanges(
    userID: string,
    accountId: string,
    externalCalendarId: string,
    cursor: string | null,
    options?: {
      excludedEventIDs?: readonly string[];
      excludedSeriesIDs?: readonly string[];
      knownEventIDs?: readonly string[];
      /** Host checks a full event-read grant; apply must revalidate its source fence. */
      microsoftReadAuthorityVerified?: boolean;
    },
  ): Promise<FetchChangesResult>;

  // Read current provider evidence before any local mutation or provider write.
  // This is a preflight, not a reservation or a distributed transaction.
  assertEventWrite?(
    userID: string,
    accountId: string,
    externalCalendarId: string,
    operation: EventWriteOperation,
  ): Promise<void>;

  // Push a Musubi event out. Adapter maps Event -> its own format.
  pushCreate(
    userID: string,
    accountId: string,
    externalCalendarId: string,
    event: Event,
    identity?: EventCreateIdentity,
    nativePlan?: NativeWritePlanV1,
  ): Promise<ExternalEventRef>;
  // Read-only recovery. null means no matching live object was observed, not
  // permission to repeat a POST (Graph does not promise an infinite dedup window).
  findCreatedEvent?(
    userID: string,
    accountId: string,
    externalCalendarId: string,
    identity: EventCreateIdentity,
  ): Promise<CreatedEventEvidence | null>;
  // Read current content without accepting its validator as a write baseline.
  readEvent?(
    userID: string,
    accountId: string,
    externalCalendarId: string,
    ref: ExternalEventRef,
    signal?: AbortSignal,
    acceptedUpdate?: AcceptedEventUpdateContext,
  ): Promise<CreatedEventEvidence | null>;
  /** One event or whole CalDAV resource, read now and projected exactly as a
   * pull projects it. null is proven absence: the calendar itself answers this
   * account and has no such event. Anything unclear throws. */
  readCalendarVersion?(
    userID: string,
    accountId: string,
    externalCalendarId: string,
    externalEventId: string,
    signal?: AbortSignal,
  ): Promise<CalendarEventVersion | null>;
  pushUpdate(
    userID: string,
    accountId: string,
    externalCalendarId: string,
    externalEventId: string,
    event: Event,
    ref?: ExternalEventRef,
    patch?: EventContentPatch,
    signal?: AbortSignal,
    nativePlan?: NativeWritePlanV1,
    acceptedUpdate?: AcceptedEventUpdateContext,
  ): Promise<{ etag?: string | null; icalUid?: string | null } | void>;
  pushDelete(
    userID: string,
    accountId: string,
    externalCalendarId: string,
    externalEventId: string,
    ref?: ExternalEventRef,
    signal?: AbortSignal,
  ): Promise<void>;

  pushTaskCreate?(
    userID: string,
    accountId: string,
    externalCalendarId: string,
    task: Task,
    beforeMutation?: () => Promise<void>,
    signal?: AbortSignal,
    nativePlan?: NativeWritePlanV1,
  ): Promise<ExternalTaskRef>;
  projectTask?(task: Task): TaskProjection;
  readTask?(userID: string, accountID: string, externalCalendarID: string, ref: ExternalTaskRef, signal?: AbortSignal): Promise<TaskReadEvidence | null>;
  /** Refuses a write no writer can make. `legacyRecurrence`: the native
   * resource has recurrence lines outside the v1 profile that this change must
   * edit, so only the legacy writer makes it without loss. `read`: the
   * resource as it read it for an update, when it reads one. */
  assertTaskWrite?(userID: string, accountID: string, externalCalendarID: string, operation: TaskWriteOperation): Promise<{ legacyRecurrence?: true; read?: TaskReadEvidence } | void>;
  pushTaskUpdate?(
    userID: string,
    accountId: string,
    externalCalendarId: string,
    externalTaskId: string,
    task: Task,
    ref?: ExternalTaskRef,
    patch?: TaskProjection,
    signal?: AbortSignal,
    nativePlan?: NativeWritePlanV1,
  ): Promise<{ etag?: string | null; icalUid?: string | null } | void>;
  pushTaskDelete?(
    userID: string,
    accountId: string,
    externalCalendarId: string,
    externalTaskId: string,
    ref?: ExternalTaskRef,
    signal?: AbortSignal,
  ): Promise<void>;

  // Calendar-level writes — create/rename/recolor/delete the calendar itself
  // on the provider. Callers must abort the local change when these throw.
  createCalendar(
    userID: string,
    accountId: string,
    data: { name: string; color: string },
  ): Promise<{ externalId: string }>;
  updateCalendar(
    userID: string,
    accountId: string,
    externalCalendarId: string,
    data: { name: string; color: string },
  ): Promise<void>;
  deleteCalendar(
    userID: string,
    accountId: string,
    externalCalendarId: string,
  ): Promise<void>;
};
