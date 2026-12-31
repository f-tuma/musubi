import { scopeCalendarAdapter, withAccountBudgetScope, providerDeferral, createSdkBudgetHttp, rawProviderFetch } from "../provider_budget";
import { googlePersonalEventBridge, googlePersonalProviderPorts } from "./google_provider_bridge";
import { googleTaskProviderPorts, googleTaskDeleteProviderPorts, googleTaskCreateProviderPorts } from "./google_task_provider_bridge";
import { googleTaskProjectionFromNative } from "@musubi/provider-google";
import { googleOrganizerTransport } from "./google_organizer_delivery";
import type { NativeWritePlanV1 } from "@musubi/sync-codec";
import { pinnedJsonBodyV1 } from "../pinned_write";
import { googleReminderInstanceTransport } from "./google_reminder_instance";
import { googleRsvpMethods } from "./google_rsvp_delivery";
import { googleOccurrenceMethods } from "./google_occurrence";
import { googleEventState } from "./provider_event_state";
import { normalizeGoogleTime } from "./google_time";
import { config, logger } from "@musubi/config";
import {
  getOAuthAccountIDs,
  getGoogleOrganizerTimeEventIDs,
  hasOAuthTaskScope,
  type EventContentPatch,
} from "@musubi/db";
import { EventWriteError, isRecurrenceRuleLine, recurrenceLines, recurrenceRuleValue, GoogleReminderWriteSchema, DEFAULT_CALENDAR_COLOR } from "@musubi/types";
import type { Event, Task } from "@musubi/types";
import type {
  CalendarAdapter,
  CalendarDiscoveryResult,
  ExternalCalendarInfo,
  FetchChangesResult,
  NormalizedChange,
  NormalizedEvent,
  NormalizedTask,
  TaskProjection,
  TaskReadEvidence,
} from "../adapter";
import { assertTaskEtag, assertTaskMutationResponse, assertTaskReadResponse, ProviderTaskWriteError, requireTaskEtag } from "../task_write";
import { observedProviderFetch, observedProviderRequest } from "../provider_http_metrics";
import { getOAuthAccessToken } from "../oauth";
import { assertCompleteEventReadResponse, assertCreatedEventEvidence, eventCreateOperationID, googleEventCreateID } from "../event_create_identity";
import { isOptionalTaskError, ProviderAuthError, TaskScopeMissingError } from "../errors";
import {
  assertEventWriteEvidence,
  assertEventWriteResponse,
  assertOAuthEventWriteGrant,
  assertAcceptedEventEtag,
  assertProviderEventMutationResponse,
  requireEventEtag,
  requireEventPatch,
  strongEventEtag,
  ProviderEventWriteError,
} from "../event_write";
import { assertEventAbsent } from "../event_absence";

const GCAL = "https://www.googleapis.com/calendar/v3";
const GTASKS = "https://tasks.googleapis.com/tasks/v1";
const GOOGLE_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const TASK_LIST_PREFIX = "musubi-google-task-list:";

export function googleTaskListExternalId(taskListId: string) {
  return `${TASK_LIST_PREFIX}${taskListId}`;
}

function googleTaskListId(externalCalendarId: string) {
  return externalCalendarId.startsWith(TASK_LIST_PREFIX)
    ? externalCalendarId.slice(TASK_LIST_PREFIX.length)
    : null;
}

// Error with Google's own message when available ("Cannot delete primary
// calendar", …) — status text alone is useless to the user.
async function googleError(res: Response): Promise<Error> {
  let detail = res.statusText;
  try {
    detail = (await res.json())?.error?.message ?? detail;
  } catch (error) { if (providerDeferral(error)) throw error;
    /* keep statusText */
  }
  return new Error(`Google ${res.status}: ${detail}`);
}

// Calendar color lives on the per-user calendarList entry, not the calendar
// resource itself; colorRgbFormat=true accepts plain hex.
async function patchCalendarColor(
  accessToken: string,
  calendarId: string,
  color: string,
) {
  const res = await observedProviderFetch(
    `${GCAL}/users/me/calendarList/${encodeURIComponent(calendarId)}?colorRgbFormat=true`,
    {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        backgroundColor: color,
        foregroundColor: "#000000",
      }),
    },
  );
  if (!res.ok) throw await googleError(res);
}

export async function getGoogleAccessToken(
  userID: string,
  accountId: string,
  requireTasks = false,
  rejectedAccessToken?: string,
  signal?: AbortSignal,
) {
  const accessToken = await getOAuthAccessToken("google", userID, accountId, {
    tokenEndpoint: GOOGLE_TOKEN_ENDPOINT,
    clientId: config.social.googleWebClientID,
    clientSecret: config.social.googleClientSecret,
    subtypeKey: "error_subtype",
  }, { rejectedAccessToken, signal });
  // Refresh may return a narrower grant. Check after minting, before any Tasks
  // endpoint, including task writes that bypass discovery.
  if (requireTasks && !(await hasOAuthTaskScope(userID, "google", accountId)))
    throw new TaskScopeMissingError();
  return accessToken;
}

// Recover the concrete rejected read once. Never wrap a mutation: a retry of
// POST/PATCH/DELETE could duplicate an effect whose outcome was not observed.
function googleReadFetch(userID: string, accountId: string, initialToken: string, requireTasks = false): typeof fetch {
  let accessToken = initialToken;
  return async (input, init) => {
    if ((init?.method ?? "GET").toUpperCase() !== "GET") throw new Error("Google authentication recovery only supports GET");
    const request = () => {
      const headers = new Headers(init?.headers);
      headers.set("Authorization", `Bearer ${accessToken}`);
      return observedProviderFetch(input, { ...init, headers });
    };
    const response = await request();
    if (response.status !== 401) return response;
    await response.body?.cancel();
    accessToken = await getGoogleAccessToken(userID, accountId, requireTasks, accessToken, init?.signal ?? undefined);
    const retried = await request();
    if (retried.status !== 401) return retried;
    await retried.body?.cancel();
    // Invalid access alone does not prove the refresh grant is revoked.
    throw new ProviderAuthError("google", "resource_401", undefined, false);
  };
}

// "What UTC instant is <local wall-clock time> in <tz>?" — via Intl, no tz lib.
// ponytail: single-iteration approximation; can be 1h off in the hour around a
// DST transition. Good enough for exception stamps.
function zonedToUtc(
  y: number,
  mo: number,
  d: number,
  h: number,
  mi: number,
  s: number,
  tz: string,
): Date {
  const guess = Date.UTC(y, mo - 1, d, h, mi, s);
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const p = Object.fromEntries(
    dtf.formatToParts(new Date(guess)).map((x) => [x.type, x.value]),
  );
  const wallAtGuess = Date.UTC(
    +p.year,
    +p.month - 1,
    +p.day,
    +p.hour % 24,
    +p.minute,
    +p.second,
  );
  return new Date(guess - (wallAtGuess - guess));
}

const toICalUTC = (d: Date) =>
  d
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");

// Normalize Google's recurrence lines into what our expansion (rrule lib)
// provably handles — verified empirically:
//  - EXDATE;TZID=…  → silently IGNORED by rrule → convert to UTC EXDATE here
//  - EXDATE;VALUE=DATE:… → works (all-day, UTC-midnight anchors) → keep
//  - FREQ=YEARLY;BYMONTHDAY without BYMONTH → RFC expands monthly → anchor month
function sanitizeRecurrence(recurrence: string, start: Date): string {
  return recurrenceLines(recurrence)
    .map((line) => {
      if (isRecurrenceRuleLine(line)) {
        if (
          /FREQ=YEARLY/.test(line) &&
          /BYMONTHDAY=/.test(line) &&
          !/BYMONTH=/.test(line)
        ) {
          return `${line};BYMONTH=${start.getUTCMonth() + 1}`;
        }
        return line;
      }
      const m = line.match(/^EXDATE;TZID=([^:;]+):(.+)$/i);
      if (m) {
        const [, tz, vals] = m;
        const utc = vals.split(",").map((v) => {
          const t = v.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})$/);
          return t
            ? toICalUTC(
                zonedToUtc(+t[1], +t[2], +t[3], +t[4], +t[5], +t[6], tz),
              )
            : v;
        });
        return `EXDATE:${utc.join(",")}`;
      }
      return line;
    })
    .join("\n");
}

// Google event JSON -> NormalizedEvent
function toNormalized(item: any, observedAccessRole?: string): NormalizedEvent {
  if (item.status === "cancelled") {
    return {
      externalId: item.id,
      etag: strongEventEtag(item.etag),
      status: "cancelled",
      title: "",
      start: new Date(0),
      end: new Date(0),
      isAllDay: false,
      description: null,
      location: null,
      organizer: null,
      recurrence: null,
      url: null,
    };
  }

  const isAllDay = !item.start.dateTime;
  const start = new Date(item.start.dateTime ?? item.start.date);
  const end = isAllDay
    ? new Date(new Date(item.end.date).getTime() - 86400000) // -1 day, Google end.date is exclusive
    : new Date(item.end.dateTime);

  return {
    externalId: item.id,
    etag: strongEventEtag(item.etag),
    status: "active",
    providerState: googleEventState(item),
    creationOperationID: typeof item.extendedProperties?.private?.musubiOperationID === "string" ? item.extendedProperties.private.musubiOperationID : undefined,
    // An Events.list restricted private shell has no title or organizer. Keep
    // ordinary untitled events unchanged, including full-grant/private reads.
    title: item.summary ?? (
      (observedAccessRole === "reader" || observedAccessRole === "writerWithoutPrivateAccess") &&
      item.visibility === "private" && item.organizer == null ? "Busy" : "(untitled)"
    ),
    start,
    end,
    isAllDay,
    description: item.description ?? null,
    location: item.location ?? null,
    organizer: item.organizer?.email ?? null,
    recurrence: item.recurrence
      ? sanitizeRecurrence(item.recurrence.join("\n"), start)
      : null,
    // NOT htmlLink — that's just "open in Google Calendar" noise on every event.
    // Meet link / source url are actual event URLs.
    url: item.hangoutLink ?? item.source?.url ?? null,
  };
}

// Google wants iCal lines with prefixes; our bare "FREQ=..." needs one.
// All-day series use DATE-typed dtstart, so EXDATE/UNTIL must be dates too
// (RFC 5545: exception/until value type must match DTSTART's).
function toGoogleRecurrence(recurrence: string, isAllDay: boolean): string[] {
  // Every stored line is sent or refused with its reason; none is dropped.
  return recurrenceLines(recurrence)
    .filter((line) => !/^DTSTART[;:]/i.test(line))
    .map((line) => {
      const rule = recurrenceRuleValue(line);
      if (rule !== null) line = `RRULE:${rule.split(";").filter(Boolean).join(";")}`;
      else if (!/^(EXDATE|RDATE|EXRULE)[;:]/i.test(line)) throw new EventWriteError("recurrence", "unsupported", "Unsupported recurrence line. No changes were saved.");
      if (!isAllDay) return line;
      if (/^EXDATE:/.test(line)) {
        const dates = line
          .slice("EXDATE:".length)
          .split(",")
          .map((v) => v.slice(0, 8));
        return `EXDATE;VALUE=DATE:${dates.join(",")}`;
      }
      return line.replace(/UNTIL=(\d{8})T\d{6}Z?/, "UNTIL=$1");
    });
}

// Musubi Event -> Google event JSON
function toGoogleEvent(event: Event) {
  return {
    summary: event.title,
    description: event.description,
    location: event.location,
    // null (not undefined) so a removed recurrence clears on PATCH.
    recurrence: event.recurrence
      ? toGoogleRecurrence(event.recurrence, event.isAllDay)
      : null,
    start: event.isAllDay
      ? { date: event.start.toISOString().slice(0, 10) }
      : { dateTime: event.start.toISOString() },
    end: event.isAllDay
      ? {
          date: new Date(event.end.getTime() + 86400000)
            .toISOString()
            .slice(0, 10),
        } // +1 day, Google exclusive
      : { dateTime: event.end.toISOString() },
  };
}

/** Calendar PATCH preserves omitted properties (including HTML and rich provider state). */
function toGoogleEventPatch(
  event: Event,
  patch: EventContentPatch | undefined,
) {
  const diff = requireEventPatch(patch);
  const next = { ...event, ...diff };
  const full = toGoogleEvent(next);
  const result: Record<string, unknown> = {};
  for (const [field, property] of [
    ["title", "summary"],
    ["description", "description"],
    ["location", "location"],
    ["recurrence", "recurrence"],
    ["start", "start"],
    ["end", "end"],
  ] as const) {
    if (diff[field] !== undefined) result[property] = full[property];
  }
  if (diff.isAllDay !== undefined) {
    result.start = full.start;
    result.end = full.end;
    if (next.recurrence) result.recurrence = full.recurrence;
  }
  return result;
}

function googleTaskDate(value: unknown) {
  if (typeof value !== "string") return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function toNormalizedGoogleTask(item: any): NormalizedTask {
  const completed = item.status === "completed";
  return {
    completedAt: googleTaskDate(item.completed),
    deleted: item.deleted === true,
    description: item.notes ?? null,
    due: googleTaskDate(item.due),
    etag: item.etag ?? null,
    externalId: item.id,
    icalUid: null,
    isAllDay: Boolean(item.due),
    percentComplete: completed ? 100 : 0,
    priority: 0,
    recurrence: null,
    relatedTo: item.parent ?? null,
    sequence: 0,
    start: null,
    status: completed ? "completed" : "needs-action",
    title: item.title ?? "(untitled)",
    url: item.links?.find((link: any) => link?.link)?.link ?? null,
  };
}

export function toGoogleTask(task: Task) {
  return {
    // Tasks API stores a calendar day, never the canonical deadline's time.
    due: task.due ? `${task.due.toISOString().slice(0, 10)}T00:00:00.000Z` : null,
    notes: task.description ?? null,
    status: task.status === "completed" ? "completed" : "needsAction",
    title: task.title,
  };
}

type GoogleTaskRequestOptions = {
  nativePlan?: NativeWritePlanV1;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  patch?: TaskProjection;
  beforeMutation?: () => Promise<void>;
  signal?: AbortSignal;
  // A GET-only recovery wrapper owns instrumentation of each network dispatch.
  readFetchImpl?: typeof fetch;
};

export async function readGoogleTask(accessToken: string, taskListId: string, externalTaskId: string, options: GoogleTaskRequestOptions = {}): Promise<TaskReadEvidence | null> {
  const readFetch: typeof fetch = options.readFetchImpl ?? ((input, init) => observedProviderRequest(options.fetchImpl ?? fetch, input, init));
  const response = await readFetch(`${options.baseUrl ?? GTASKS}/lists/${encodeURIComponent(taskListId)}/tasks/${encodeURIComponent(externalTaskId)}`, { signal: options.signal, headers: { Authorization: `Bearer ${accessToken}`, "Cache-Control": "no-cache" }, redirect: "error" });
  if (response.status === 404 || response.status === 410) return null;
  assertTaskReadResponse(response);
  const value = await response.json();
  if (value.id !== externalTaskId || typeof value.title !== "string" || !["needsAction", "completed"].includes(value.status)) throw new ProviderTaskWriteError("task-projection-unavailable");
  // Assigned Docs/Spaces tasks have different writable fields and deletion
  // semantics. They are readable, but not general Musubi write destinations.
  if (value.assignmentInfo) throw new ProviderTaskWriteError("task-source-read-only");
  return { ref: { externalTaskId: value.id, etag: requireTaskEtag(value.etag), icalUid: null }, projection: googleTaskProjectionFromNative(value), task: toNormalizedGoogleTask(value) };
}

export async function createGoogleTask(
  accessToken: string,
  taskListId: string,
  task: Task,
  options: GoogleTaskRequestOptions = {},
) {
  options.signal?.throwIfAborted();
  const fetchImpl = options.fetchImpl ?? fetch;
  const baseUrl = options.baseUrl ?? GTASKS;
  await options.beforeMutation?.();
  options.signal?.throwIfAborted();
  const res = await observedProviderRequest(fetchImpl,
    `${baseUrl}/lists/${encodeURIComponent(taskListId)}/tasks`,
    {
      method: "POST",
      signal: options.signal,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(options.nativePlan ? pinnedJsonBodyV1(options.nativePlan) : toGoogleTask(task)),
    },
  );
  assertTaskMutationResponse(res);
  const created = await res.json();
  if (typeof created.id !== "string" || !created.id) throw new ProviderTaskWriteError("task-write-failed", "unconfirmed");
  return {
    etag: requireTaskEtag(created.etag),
    externalTaskId: created.id,
    icalUid: null,
  };
}

export async function updateGoogleTask(
  accessToken: string,
  taskListId: string,
  externalTaskId: string,
  task: Task,
  etag: string | null | undefined,
  options: GoogleTaskRequestOptions = {},
) {
  options.signal?.throwIfAborted();
  requireTaskEtag(etag);
  const fetchImpl = options.fetchImpl ?? fetch;
  const baseUrl = options.baseUrl ?? GTASKS;
  const current = await readGoogleTask(accessToken, taskListId, externalTaskId, options);
  if (!current) throw new ProviderTaskWriteError("task-provider-conflict");
  assertTaskEtag(etag, current.ref.etag);
  const patch = options.nativePlan ? pinnedJsonBodyV1(options.nativePlan, Object.keys(options.patch ?? {})) : options.patch ?? toGoogleTask(task);
  if (Object.keys(patch).some(key => !["title", "notes", "status", "due"].includes(key))) throw new ProviderTaskWriteError("task-projection-unavailable");
  if (!Object.keys(patch).length) return { etag, icalUid: null };
  await options.beforeMutation?.();
  options.signal?.throwIfAborted();
  const res = await observedProviderRequest(fetchImpl,
    `${baseUrl}/lists/${encodeURIComponent(taskListId)}/tasks/${encodeURIComponent(externalTaskId)}`,
    {
      method: "PATCH",
      signal: options.signal,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
        "If-Match": requireTaskEtag(etag),
      },
      body: JSON.stringify(patch),
    },
  );
  assertTaskMutationResponse(res);
  const updated = await res.json();
  return { etag: requireTaskEtag(updated.etag), icalUid: null };
}

export async function deleteGoogleTask(
  accessToken: string,
  taskListId: string,
  externalTaskId: string,
  etag: string | null | undefined,
  options: GoogleTaskRequestOptions = {},
) {
  options.signal?.throwIfAborted();
  requireTaskEtag(etag);
  const fetchImpl = options.fetchImpl ?? fetch;
  const baseUrl = options.baseUrl ?? GTASKS;
  const current = await readGoogleTask(accessToken, taskListId, externalTaskId, options);
  if (!current) return;
  assertTaskEtag(etag, current.ref.etag);
  await options.beforeMutation?.();
  options.signal?.throwIfAborted();
  const res = await observedProviderRequest(fetchImpl,
    `${baseUrl}/lists/${encodeURIComponent(taskListId)}/tasks/${encodeURIComponent(externalTaskId)}`,
    {
      method: "DELETE",
      signal: options.signal,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "If-Match": requireTaskEtag(etag),
      },
    },
  );
  if (!res.ok && res.status !== 404 && res.status !== 410) {
    assertTaskMutationResponse(res);
  }
}

export async function fetchGoogleTaskChanges(
  accessToken: string,
  taskListId: string,
  options: { fetchImpl?: typeof fetch; baseUrl?: string } = {},
): Promise<FetchChangesResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const baseUrl = options.baseUrl ?? GTASKS;
  const changes: NormalizedChange[] = [];
  let pageToken: string | undefined;

  do {
    const params = new URLSearchParams({
      maxResults: "100",
      showCompleted: "true",
      showDeleted: "true",
      showHidden: "true",
    });
    if (pageToken) params.set("pageToken", pageToken);
    const res = await fetchImpl(
      `${baseUrl}/lists/${encodeURIComponent(taskListId)}/tasks?${params}`,
      { headers: { Authorization: `Bearer ${accessToken}` } },
    );
    if (!res.ok)
      throw new Error(`Google Tasks ${res.status} ${res.statusText}`);
    const data = await res.json();
    for (const item of data.items ?? []) {
      changes.push({ kind: "task", data: toNormalizedGoogleTask(item) });
    }
    pageToken = data.nextPageToken;
  } while (pageToken);

  // Google Tasks has no collection sync token. A complete, paginated read is
  // the only safe way to notice removals that have aged out of its tombstones.
  return { changes, nextCursor: null, reset: true };
}

export function toExternalGoogleTaskList(list: any): ExternalCalendarInfo {
  return {
    color: DEFAULT_CALENDAR_COLOR,
    externalId: googleTaskListExternalId(list.id),
    name: list.title ?? "Tasks",
    supportsEvents: false,
    supportsTasks: true,
  };
}

async function listGoogleTaskLists(accessToken: string, fetchImpl: typeof fetch = fetch) {
  const lists: any[] = [];
  let pageToken: string | undefined;
  do {
    const params = new URLSearchParams({ maxResults: "100" });
    if (pageToken) params.set("pageToken", pageToken);
    const res = await fetchImpl(`${GTASKS}/users/@me/lists?${params}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!res.ok) throw await googleError(res);
    const data = await res.json();
    lists.push(...(data.items ?? []));
    pageToken = data.nextPageToken;
  } while (pageToken);
  return lists;
}

type GoogleReadOptions = {
  timeModels?: boolean;
  organizerTimeEventIDs?: ReadonlySet<string>;
  reminderEvidence?: boolean;
  rsvpEvidence?: boolean;
};

/** Google answers 404 for every event of a calendar the account lost. After a
 * first miss the event is absent only when the account can still read the
 * calendar's events and a second read misses it too. Anything else throws. */
async function assertGoogleEventAbsent(fetchImpl: typeof fetch, authorization: Record<string, string>, externalCalendarId: string, externalEventId: string, signal?: AbortSignal) {
  const init: RequestInit = { headers: { ...authorization, "Cache-Control": "no-cache" }, redirect: "error", signal };
  const calendar = encodeURIComponent(externalCalendarId);
  const listed = await fetchImpl(`${GCAL}/users/me/calendarList/${calendar}`, init);
  assertCompleteEventReadResponse(listed);
  const entry = await listed.json();
  if (entry.id !== externalCalendarId || entry.deleted || !["owner", "writer", "reader"].includes(entry.accessRole))
    throw new ProviderEventWriteError("provider-conflict");
  const again = await fetchImpl(`${GCAL}/calendars/${calendar}/events/${encodeURIComponent(externalEventId)}`, init);
  if (![404, 410].includes(again.status)) throw new ProviderEventWriteError("provider-conflict");
}

/** One native item as a pull stores it. An occurrence needs its complete series
 * master when time models are on. */
function pulledGoogleEvent(item: any, master: any, accessRole: string | undefined, options: GoogleReadOptions): NormalizedEvent {
  if (options.timeModels) return normalizeGoogleTime(item, toNormalized({ ...item, recurrence: undefined }, accessRole), master);
  const event = toNormalized(item, accessRole);
  if (item.status === "cancelled" || item.recurringEventId || item.originalStartTime || item.recurrence?.length) return event;
  // Only exact persisted organizer sources carry this continuation proof.
  // Never upgrade unrelated personal/secondary events merely because the
  // organizer feature is enabled.
  const read = options.organizerTimeEventIDs?.has(item.id) ? normalizeGoogleTime(item, event) : event;
  if (options.reminderEvidence || options.rsvpEvidence) {
    try { read.reminderTimeEvidence = normalizeGoogleTime(item, read).timeModel; }
    catch (error) { if (providerDeferral(error)) throw error;
      // RSVP comparison fails closed without native time evidence. A valid
      // unsupported time shape must not prevent ordinary legacy ingestion.
      if (options.reminderEvidence) throw error;
    }
  }
  return read;
}

async function googleReadOptions(userID: string, accountId: string, externalCalendarId: string): Promise<GoogleReadOptions> {
  return { timeModels: config.api.eventTimeEditsEnabled, organizerTimeEventIDs: new Set(await getGoogleOrganizerTimeEventIDs(userID, accountId, externalCalendarId)), reminderEvidence: config.api.providerReminderEditsEnabled, rsvpEvidence: config.api.providerRsvpEditsEnabled };
}

/** An occurrence whose content and slot are what its series says. */
function followsGoogleSeries(event: NormalizedEvent, master: NormalizedEvent) {
  const start = event.originalStart && new Date(event.originalStart.value + (event.originalStart.kind === "date" ? "T00:00:00.000Z" : ""));
  const zone = (value: NormalizedEvent) => value.timeModel?.kind === "zoned" ? value.timeModel.timeZone : value.timeModel?.kind;
  return !event.isCanceled && !!start && event.start.getTime() === start.getTime()
    && event.end.getTime() - event.start.getTime() === master.end.getTime() - master.start.getTime()
    && event.isAllDay === master.isAllDay && zone(event) === zone(master)
    && event.title === master.title && event.description === master.description && event.location === master.location && event.url === master.url;
}

export async function fetchGoogleChanges(
  accessToken: string,
  externalCalendarId: string,
  cursor: string | null,
  options: {
    fetchImpl?: typeof fetch;
    baseUrl?: string;
  } & GoogleReadOptions = {},
): Promise<FetchChangesResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const baseUrl = options.baseUrl ?? GCAL;
  const changes: NormalizedChange[] = [];
  const items: any[] = [];
  const observedRoles = new WeakMap<object, string>();
  let currentCursor = cursor;
  let pageToken: string | undefined;
  let nextSyncToken: string | undefined;
  let reset = options.timeModels === true && cursor === null;
  let done = false;

  while (!done) {
    const params = new URLSearchParams();
    if (options.timeModels) params.set("showDeleted", "true");
    if (currentCursor) params.set("syncToken", currentCursor);
    if (pageToken) params.set("pageToken", pageToken);

    const res = await fetchImpl(
      `${baseUrl}/calendars/${encodeURIComponent(externalCalendarId)}/events?${params}`,
      { headers: { Authorization: `Bearer ${accessToken}` } },
    );

    // Cursor expired → discard any partial incremental pages and restart as a
    // full set. The engine will sweep provider mappings absent from that set.
    if (res.status === 410) {
      if (!currentCursor) throw new Error("Google full event listing returned 410.");
      reset = true;
      currentCursor = null;
      pageToken = undefined;
      changes.length = 0;
      items.length = 0;
      continue;
    }
    if (!res.ok) throw new Error(`Google ${res.status} ${res.statusText}`);

    const data = await res.json();
    for (const item of data.items ?? []) {
      items.push(item);
      if (item && typeof item === "object" && typeof data.accessRole === "string") observedRoles.set(item, data.accessRole);
    }

    if (data.nextPageToken) {
      pageToken = data.nextPageToken;
    } else {
      nextSyncToken = data.nextSyncToken;
      done = true;
    }
  }

  const masters = new Map(items.filter(item => !item.recurringEventId).map(item => [item.id, item]));
  if (options.timeModels) {
    for (const item of items) {
      if (!item.recurringEventId || masters.has(item.recurringEventId)) continue;
      const response = await fetchImpl(`${baseUrl}/calendars/${encodeURIComponent(externalCalendarId)}/events/${encodeURIComponent(item.recurringEventId)}`, { headers: { Authorization: `Bearer ${accessToken}` } });
      if (!response.ok) throw new Error(`Google series hydration ${response.status}`);
      const master = await response.json();
      if (master.id !== item.recurringEventId) throw new Error("Google series hydration returned another identity.");
      masters.set(master.id, master);
      items.push(master);
    }
  }
  for (const item of items.filter(item => !options.timeModels || !item.recurringEventId || masters.get(item.recurringEventId)?.status !== "cancelled"))
    changes.push({ kind: "event", data: pulledGoogleEvent(item, masters.get(item.recurringEventId), observedRoles.get(item), options) });
  if (options.timeModels) changes.sort((a, b) => Number(a.kind === "event" && !!a.data.externalSeriesID) - Number(b.kind === "event" && !!b.data.externalSeriesID));
  return { changes, nextCursor: nextSyncToken ?? currentCursor, reset };
}

/** The local explicit model has one zone for both endpoints. Do not erase
 * Google's independently specified end zone when proving a reminder ACK. */
export function googleReminderEventEvidence(data: any) {
  if (data.end?.timeZone != null && data.end.timeZone !== data.start?.timeZone)
    throw new EventWriteError("event-write", "unsupported");
  return assertCreatedEventEvidence(normalizeGoogleTime(data, toNormalized(data)));
}

export const googleAdapter: CalendarAdapter = scopeCalendarAdapter({
  provider: "google",
  googleTaskCreateV1(userID, accountID, capture) {
    return {
      ports: googleTaskCreateProviderPorts(userID, accountID, capture,
        (signal, rejected) => getGoogleAccessToken(userID, accountID, true, rejected, signal)),
      normalizeObservation(read) {
        if (read.kind !== "present") return null;
        return { ref: { externalTaskId: read.task.id, etag: read.etag, icalUid: null }, projection: googleTaskProjectionFromNative(read.task) };
      },
    };
  },
  googleTaskDeleteV1(userID, accountID, capture) {
    return {
      ports: googleTaskDeleteProviderPorts(userID, accountID, capture,
        (signal, rejected) => getGoogleAccessToken(userID, accountID, true, rejected, signal)),
      normalizeObservation(read) {
        if (read.kind !== "present") return null;
        return { ref: { externalTaskId: read.task.id, etag: read.etag, icalUid: null }, projection: googleTaskProjectionFromNative(read.task) };
      },
    };
  },
  googleTaskUpdateV1(userID, accountID, capture) {
    return {
      ports: googleTaskProviderPorts(userID, accountID, capture,
        (signal, rejected) => getGoogleAccessToken(userID, accountID, true, rejected, signal)),
      normalizeObservation(read) {
        if (read.kind !== "present") return null;
        return { ref: { externalTaskId: read.task.id, etag: read.etag, icalUid: null }, projection: googleTaskProjectionFromNative(read.task) };
      },
    };
  },
  googlePersonalCreateV1(userID, accountID, capture) {
    return {
      ports: googlePersonalProviderPorts(userID, accountID, capture,
        signal => getGoogleAccessToken(userID, accountID, false, undefined, signal)),
      normalizeObservation(read) {
        if (read.kind !== "present") return null;
        return { ref: { externalEventId: read.event.id, etag: read.etag },
          event: assertCreatedEventEvidence(toNormalized(read.event)) };
      },
    };
  },
  googlePersonalContentV1(userID, accountID, capture) {
    return {
      ports: googlePersonalProviderPorts(userID, accountID, capture,
        signal => getGoogleAccessToken(userID, accountID, false, undefined, signal)),
      normalizeObservation(read) {
        if (read.kind !== "present") return null;
        return { ref: { externalEventId: read.event.id, etag: read.etag },
          event: assertCreatedEventEvidence(toNormalized(read.event)) };
      },
    };
  },
  googlePersonalDeleteV1(userID, accountID, capture) {
    return {
      ports: googlePersonalProviderPorts(userID, accountID, capture,
        signal => getGoogleAccessToken(userID, accountID, false, undefined, signal)),
      normalizeObservation(read) {
        if (read.kind !== "present") return null;
        return { ref: { externalEventId: read.event.id, etag: read.etag },
          event: assertCreatedEventEvidence(toNormalized(read.event)) };
      },
    };
  },
  organizer: googleOrganizerTransport(async (user, account) => { const token = await getGoogleAccessToken(user, account); await assertOAuthEventWriteGrant(user, "google", account); return token; }),
  ...googleOccurrenceMethods(getGoogleAccessToken, toNormalized),
  ...googleRsvpMethods(async (user, account) => {
    const token = await getGoogleAccessToken(user, account);
    await assertOAuthEventWriteGrant(user, "google", account);
    return token;
  }),
  reminderInstance: googleReminderInstanceTransport(async (user, account) => {
    const token = await getGoogleAccessToken(user, account);
    await assertOAuthEventWriteGrant(user, "google", account);
    return token;
  }),
  projectEvent(event) { return toNormalized({ ...toGoogleEvent(event), id: event.id }); },

  async listAccounts(
    userID: string,
    accountId?: string,
    options?: { metadataOnly?: boolean },
  ): Promise<{ id: string; label: string }[]> {
    const ids = await getOAuthAccountIDs(userID, "google", accountId);
    if (options?.metadataOnly) return ids.map(id => ({ id, label: id }));
    return Promise.all(
      ids.map(async (id) => withAccountBudgetScope("google", userID, id, async () => {
        let label = id;
        try {
          const accessToken = await getGoogleAccessToken(userID, id);
          const res = await observedProviderFetch(
            "https://www.googleapis.com/oauth2/v3/userinfo",
            {
              headers: { Authorization: `Bearer ${accessToken}` },
            },
          );
          if (res.ok) {
            const d = await res.json();
            label = d.email ?? d.name ?? id;
          }
        } catch (error) { if (providerDeferral(error)) throw error;
          if (providerDeferral(error)) throw error;
          /* fall back to id */
        }
        return { id, label };
      })),
    );
  },

  async listCalendars(
    userID: string,
    accountId: string,
  ): Promise<CalendarDiscoveryResult> {
    const accessToken = await getGoogleAccessToken(userID, accountId);
    const readFetch = googleReadFetch(userID, accountId, accessToken);
    const calendars: ExternalCalendarInfo[] = [];
    const availabilityCalendars: { externalId: string; name: string }[] = [];
    let pageToken: string | undefined;
    // The engine sweeps absent mirrors only after this complete discovery.
    do {
      const params = new URLSearchParams();
      if (pageToken) params.set("pageToken", pageToken);
      const res = await readFetch(`${GCAL}/users/me/calendarList?${params}`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (!res.ok) throw await googleError(res);
      const data = await res.json();
      if (!Array.isArray(data.items)) throw new Error("Incomplete Google calendar discovery");
      for (const c of data.items) {
        // An Events mirror cannot represent a free/busy-only grant. Exclude it
        // from the authoritative detail-calendar set so a downgraded mirror is
        // removed before any (possibly failing) event fetch retains old details.
        // Busy interval reads require the separate Freebusy API/model.
        if (c.accessRole === "freeBusyReader") {
          if (typeof c.id !== "string" || !c.id) throw new Error("Incomplete Google availability discovery");
          availabilityCalendars.push({ externalId: c.id, name: typeof c.summary === "string" ? c.summary : "Google availability" });
          continue;
        }
        calendars.push({
          externalId: c.id,
          name: c.summary,
          color: c.backgroundColor,
          readOnly: c.accessRole !== "owner" && c.accessRole !== "writer",
          googleAccessRole: ["owner", "writer", "reader", "writerWithoutPrivateAccess"].includes(c.accessRole) ? c.accessRole : "unknown",
          supportsEvents: true,
          supportsTasks: false,
        });
      }
      pageToken = data.nextPageToken;
    } while (pageToken);
    if (!(await hasOAuthTaskScope(userID, "google", accountId))) {
      return { calendars, availabilityCalendars, taskListsComplete: false };
    }
    try {
      const taskLists = await listGoogleTaskLists(accessToken, googleReadFetch(userID, accountId, accessToken, true));
      return {
        availabilityCalendars,
        calendars: [...calendars, ...taskLists.map(toExternalGoogleTaskList)],
        taskListsComplete: true,
      };
    } catch (error) { if (providerDeferral(error)) throw error;
      if (!isOptionalTaskError(error)) throw error;
      logger.warn("sync.tasks.discovery_unavailable", {
        provider: "google",
        userId: userID,
        accountId,
      });
      return { calendars, availabilityCalendars, taskListsComplete: false };
    }
  },

  async fetchChanges(
    userID,
    accountId,
    externalCalendarId,
    cursor,
  ): Promise<FetchChangesResult> {
    const accessToken = await getGoogleAccessToken(userID, accountId);
    const taskListId = googleTaskListId(externalCalendarId);
    if (taskListId && !(await hasOAuthTaskScope(userID, "google", accountId)))
      throw new TaskScopeMissingError();
    return taskListId
      ? fetchGoogleTaskChanges(accessToken, taskListId, { fetchImpl: googleReadFetch(userID, accountId, accessToken, true) })
      : fetchGoogleChanges(accessToken, externalCalendarId, cursor, { fetchImpl: googleReadFetch(userID, accountId, accessToken), ...await googleReadOptions(userID, accountId, externalCalendarId) });
  },

  async assertEventWrite(userID, accountId, externalCalendarId, operation) {
    if (operation.acceptedUpdate) {
      if (operation.action !== "update" || !operation.nativePlan || !operation.external)
        throw new ProviderEventWriteError("event-diff-unavailable");
      await googlePersonalEventBridge(userID, accountId, externalCalendarId,
        operation.external.externalEventId, operation.acceptedUpdate,
        signal => getGoogleAccessToken(userID, accountId, false, undefined, signal))
        .preflight(operation.nativePlan, operation.external.etag, operation.signal);
      return;
    }
    const accessToken = await getGoogleAccessToken(userID, accountId);
    await assertOAuthEventWriteGrant(userID, "google", accountId);
    const headers = { Authorization: `Bearer ${accessToken}` };
    const response = await observedProviderFetch(
      `${GCAL}/users/me/calendarList/${encodeURIComponent(externalCalendarId)}`,
      { headers, signal: operation.signal },
    );
    assertEventWriteResponse(response);
    const calendar = await response.json();
    assertEventWriteEvidence(
      typeof calendar.accessRole === "string"
        ? ["owner", "writer"].includes(calendar.accessRole)
        : undefined,
      "event-write",
    );
    // A calendar grant does not make an invited copy an organizer's meeting.
    // DELETE can cancel an organizer copy, but only removes an attendee copy.
    if (operation.action !== "create" && operation.external) {
      requireEventEtag(operation.external.etag);
      if (operation.action === "update" && !operation.nativePlan)
        toGoogleEventPatch(operation.event, operation.patch);
      const response = await observedProviderFetch(
        `${GCAL}/calendars/${encodeURIComponent(externalCalendarId)}/events/${encodeURIComponent(operation.external.externalEventId)}`,
        { headers, signal: operation.signal },
      );
      if (operation.action === "delete" && [404, 410].includes(response.status))
        return;
      assertEventWriteResponse(response);
      const current = await response.json();
      assertAcceptedEventEtag(operation.external.etag, current.etag);
      // Google documents self=false as the default on an organizer object.
      // An absent organizer object is not evidence of that default.
      const self =
        typeof current.organizer?.self === "boolean"
          ? current.organizer.self
          : typeof current.organizer?.email === "string" &&
              current.organizer.email
            ? false
            : undefined;
      if (self === true && Array.isArray(current.attendees) && current.attendees.some((guest: { self?: boolean; organizer?: boolean }) => !guest.self && !guest.organizer)) throw new EventWriteError("organizer", "unsupported", "Use the explicit Google organizer action to notify guests.");
      assertEventWriteEvidence(
        operation.action === "delete" && self === false ? true : self,
        "organizer",
      );
    }
  },

  async readReminderState(userID, accountId, externalCalendarId, ref, signal) {
    const response = await observedProviderFetch(`${GCAL}/calendars/${encodeURIComponent(externalCalendarId)}/events/${encodeURIComponent(ref.externalEventId)}`, { headers: { Authorization: `Bearer ${await getGoogleAccessToken(userID, accountId)}`, "Cache-Control": "no-cache" }, redirect: "error", signal });
    if ([404, 410].includes(response.status)) return null;
    assertCompleteEventReadResponse(response);
    const data = await response.json();
    if (data.id !== ref.externalEventId) throw new ProviderEventWriteError("provider-conflict");
    if (data.status === "cancelled") return null;
    if (data.recurringEventId || data.originalStartTime || data.recurrence?.length)
      throw new EventWriteError("event-write", "unsupported");
    return { ref: { externalEventId: data.id, etag: requireEventEtag(strongEventEtag(data.etag)) }, state: googleEventState(data), event: googleReminderEventEvidence(data) };
  },

  async writeReminders(userID, accountId, externalCalendarId, ref, input, signal, beforeWrite) {
    if (!beforeWrite) throw new EventWriteError("event-write", "unsupported");
    if (!config.api.providerReminderEditsEnabled) throw new EventWriteError("event-write", "unsupported");
    const reminders = GoogleReminderWriteSchema.parse(input);
    await assertOAuthEventWriteGrant(userID, "google", accountId);
    const accessToken = await getGoogleAccessToken(userID, accountId);
    const calendarResponse = await observedProviderFetch(`${GCAL}/users/me/calendarList/${encodeURIComponent(externalCalendarId)}`, { headers: { Authorization: `Bearer ${accessToken}` }, redirect: "error", signal });
    assertEventWriteResponse(calendarResponse);
    const calendar = await calendarResponse.json();
    assertEventWriteEvidence(typeof calendar.accessRole === "string" ? ["owner", "writer"].includes(calendar.accessRole) : undefined, "event-write");
    const baseline = await googleAdapter.readReminderState!(userID, accountId, externalCalendarId, ref, signal);
    if (!baseline) throw new ProviderEventWriteError("provider-conflict");
    assertAcceptedEventEtag(ref.etag, baseline.ref.etag);
    await beforeWrite();
    signal?.throwIfAborted();
    // Only this authenticated copy's reminders change, never participants/time.
    const response = await observedProviderFetch(`${GCAL}/calendars/${encodeURIComponent(externalCalendarId)}/events/${encodeURIComponent(ref.externalEventId)}?sendUpdates=none`, { method: "PATCH", headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json", "If-Match": requireEventEtag(ref.etag) }, body: JSON.stringify({ reminders }), redirect: "error", signal });
    assertProviderEventMutationResponse(response);
    const data = await response.json().catch(error => { if (providerDeferral(error)) throw error; return null; });
    if (data?.id !== ref.externalEventId) throw new ProviderEventWriteError("provider-write-failed", "unconfirmed", response.status);
    const etag = strongEventEtag(data.etag);
    if (!etag) throw new ProviderEventWriteError("provider-version-unavailable", "unconfirmed", response.status);
    try {
      if (data.recurringEventId || data.originalStartTime || data.recurrence?.length)
        throw new Error("Unsupported recurring reminder evidence");
      return { ref: { externalEventId: data.id, etag }, state: googleEventState(data), event: googleReminderEventEvidence(data) };
    } catch (error) { if (providerDeferral(error)) throw error;
      throw new ProviderEventWriteError("provider-write-failed", "unconfirmed", response.status);
    }
  },

  async readEvent(userID, accountId, externalCalendarId, ref, signal, acceptedUpdate) {
    if (acceptedUpdate) {
      const evidence = await googlePersonalEventBridge(userID, accountId, externalCalendarId,
        ref.externalEventId, acceptedUpdate,
        signal => getGoogleAccessToken(userID, accountId, false, undefined, signal)).read(signal);
      if (evidence.kind !== "present") return null;
      const event = assertCreatedEventEvidence(toNormalized(evidence.event));
      return { ref: { externalEventId: evidence.event.id, etag: evidence.etag }, event };
    }
    const response = await observedProviderFetch(
      `${GCAL}/calendars/${encodeURIComponent(externalCalendarId)}/events/${encodeURIComponent(ref.externalEventId)}`,
      { headers: { Authorization: `Bearer ${await getGoogleAccessToken(userID, accountId)}`, "Cache-Control": "no-cache" }, redirect: "error", signal },
    );
    if ([404, 410].includes(response.status)) return null;
    assertCompleteEventReadResponse(response);
    const data = await response.json();
    if (data.id !== ref.externalEventId) throw new ProviderEventWriteError("provider-conflict");
    if (data.status === "cancelled") return null;
    const event = assertCreatedEventEvidence(toNormalized(data));
    return { ref: { externalEventId: data.id, etag: strongEventEtag(data.etag) }, event };
  },

  async readCalendarVersion(userID, accountId, externalCalendarId, externalEventId, signal) {
    const fetchImpl = googleReadFetch(userID, accountId, await getGoogleAccessToken(userID, accountId));
    const calendar = encodeURIComponent(externalCalendarId);
    const read = async (path: string, id: string) => {
      const response = await fetchImpl(`${GCAL}${path}`, { headers: { "Cache-Control": "no-cache" }, redirect: "error", signal });
      if ([404, 410].includes(response.status)) return null;
      assertCompleteEventReadResponse(response);
      const data = await response.json();
      if (data.id !== id) throw new ProviderEventWriteError("provider-conflict");
      return data;
    };
    const event = (id: string) => read(`/calendars/${calendar}/events/${encodeURIComponent(id)}`, id);
    const item = await event(externalEventId);
    if (!item) {
      await assertGoogleEventAbsent(fetchImpl, {}, externalCalendarId, externalEventId, signal);
      return null;
    }
    // A cancelled occurrence is still one the series holds, as cancelled.
    if (item.status === "cancelled" && !item.recurringEventId) return null;
    const master = item.recurringEventId ? await event(item.recurringEventId) : undefined;
    if (master === null || master?.status === "cancelled") throw new ProviderEventWriteError("provider-conflict");
    const list = await read(`/users/me/calendarList/${calendar}`, externalCalendarId);
    if (typeof list?.accessRole !== "string") throw new ProviderEventWriteError("provider-conflict");
    const options = await googleReadOptions(userID, accountId, externalCalendarId);
    const data = pulledGoogleEvent(item, master, list.accessRole, options);
    return {
      change: { kind: "event", data },
      followsSeries: !!options.timeModels && !!master && followsGoogleSeries(data, pulledGoogleEvent(master, undefined, list.accessRole, options)),
    };
  },

  async findCreatedEvent(userID, accountId, externalCalendarId, identity) {
    const id = googleEventCreateID(identity);
    const authorization = { Authorization: `Bearer ${await getGoogleAccessToken(userID, accountId)}` };
    const response = await observedProviderFetch(
      `${GCAL}/calendars/${encodeURIComponent(externalCalendarId)}/events/${id}`,
      {
        headers: { ...authorization, "Cache-Control": "no-cache" },
        redirect: "error",
        signal: identity?.signal,
      },
    );
    if (response.status === 404) {
      if (identity.proveAbsence) await assertGoogleEventAbsent(observedProviderFetch, authorization, externalCalendarId, id, identity.signal);
      return null;
    }
    if (response.status === 410)
      throw new ProviderEventWriteError("provider-conflict");
    assertCompleteEventReadResponse(response);
    const data = await response.json();
    if (
      data.id !== id ||
      data.extendedProperties?.private?.musubiOperationID !==
        eventCreateOperationID(identity)
    )
      throw new ProviderEventWriteError("provider-conflict");
    const event = assertCreatedEventEvidence(toNormalized(data));
    return {
      ref: { externalEventId: id, etag: strongEventEtag(data.etag) },
      event,
    };
  },

  async pushCreate(
    userID,
    accountId,
    externalCalendarId,
    event: Event,
    identity,
    nativePlan,
  ) {
    const accessToken = await getGoogleAccessToken(userID, accountId);
    const res = await observedProviderFetch(
      `${GCAL}/calendars/${encodeURIComponent(externalCalendarId)}/events`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(nativePlan ? pinnedJsonBodyV1(nativePlan) : {
          ...toGoogleEvent(event),
          ...(identity
            ? {
                id: googleEventCreateID(identity),
                extendedProperties: {
                  private: {
                    musubiOperationID: eventCreateOperationID(identity),
                  },
                },
              }
            : {}),
        }),
        redirect: "error",
        signal: identity?.signal,
      },
    );
    assertProviderEventMutationResponse(res);
    const data = await res.json().catch(error => { if (providerDeferral(error)) throw error; return null; });
    if (
      typeof data?.id !== "string" ||
      !data.id ||
      (identity && data.id !== googleEventCreateID(identity))
    ) {
      throw new ProviderEventWriteError(
        "provider-write-failed",
        "unconfirmed",
        res.status,
      );
    }
    return { externalEventId: data.id, etag: strongEventEtag(data.etag) };
  },

  async pushUpdate(
    userID,
    accountId,
    externalCalendarId,
    externalEventId,
    event: Event,
    ref,
    patch,
    signal,
    nativePlan,
    acceptedUpdate,
  ) {
    if (acceptedUpdate) {
      if (!nativePlan || ref?.externalEventId !== externalEventId)
        throw new ProviderEventWriteError("event-diff-unavailable");
      const evidence = await googlePersonalEventBridge(userID, accountId, externalCalendarId,
        externalEventId, acceptedUpdate,
        signal => getGoogleAccessToken(userID, accountId, false, undefined, signal))
        .update(nativePlan, ref.etag, signal);
      return evidence.kind === "written" ? { etag: evidence.etag } : undefined;
    }
    const etag = requireEventEtag(ref?.etag);
    const payload = nativePlan ? pinnedJsonBodyV1(nativePlan) : toGoogleEventPatch(event, patch);
    if (Object.keys(payload).length === 0) return; // Known local-only/no-op diff, no write.
    const accessToken = await getGoogleAccessToken(userID, accountId);
    const res = await observedProviderFetch(
      `${GCAL}/calendars/${encodeURIComponent(externalCalendarId)}/events/${encodeURIComponent(externalEventId)}`,
      {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
          "If-Match": etag,
        },
        body: JSON.stringify(payload),
        signal,
        redirect: "error", // Never turn a conditional mutation into a redirected GET.
      },
    );
    assertProviderEventMutationResponse(res);
    // A missing/malformed success body cannot authorize another write. Never
    // adopt a later GET's version without accepting its content through sync.
    const data = await res.json().catch(error => { if (providerDeferral(error)) throw error; return null; });
    return { etag: strongEventEtag(data?.etag) };
  },

  async pushDelete(
    userID,
    accountId,
    externalCalendarId,
    externalEventId,
    ref,
    signal,
  ) {
    const etag = requireEventEtag(ref?.etag);
    const accessToken = await getGoogleAccessToken(userID, accountId);
    const res = await observedProviderFetch(
      `${GCAL}/calendars/${encodeURIComponent(externalCalendarId)}/events/${encodeURIComponent(externalEventId)}`,
      {
        method: "DELETE",
        signal,
        redirect: "error",
        headers: { Authorization: `Bearer ${accessToken}`, "If-Match": etag },
      },
    );
    // Already gone is success, once the calendar itself still answers.
    if (res.status === 404 || res.status === 410)
      await assertEventAbsent(googleAdapter, { userID, accountID: accountId, externalCalendarID: externalCalendarId }, externalEventId, signal);
    else assertProviderEventMutationResponse(res);
  },

  projectTask: toGoogleTask,

  async readTask(userID, accountId, externalCalendarId, ref, signal) {
    const list = googleTaskListId(externalCalendarId);
    if (!list) throw new ProviderTaskWriteError("task-source-read-only");
    const token = await getGoogleAccessToken(userID, accountId, true, undefined, signal);
    return readGoogleTask(token, list, ref.externalTaskId, { signal, readFetchImpl: googleReadFetch(userID, accountId, token, true) });
  },

  async assertTaskWrite(userID, accountId, externalCalendarId, operation) {
    const list = googleTaskListId(externalCalendarId);
    if (!list) throw new ProviderTaskWriteError("task-source-read-only");
    const token = await getGoogleAccessToken(userID, accountId, true, undefined, operation.signal);
    const readFetchImpl = googleReadFetch(userID, accountId, token, true);
    if (operation.action === "create") {
      const response = await readFetchImpl(`${GTASKS}/users/@me/lists/${encodeURIComponent(list)}`, { signal: operation.signal, headers: { Authorization: `Bearer ${token}` }, redirect: "error" });
      assertTaskReadResponse(response);
      if ((await response.json()).id !== list) throw new ProviderTaskWriteError("task-projection-unavailable");
      return;
    }
    if (!operation.external) throw new ProviderTaskWriteError("task-version-unavailable");
    const current = await readGoogleTask(token, list, operation.external.externalTaskId, { signal: operation.signal, readFetchImpl });
    if (!current && operation.action === "delete") return;
    if (!current) throw new ProviderTaskWriteError("task-provider-conflict");
    assertTaskEtag(operation.external.etag, current.ref.etag);
  },

  async pushTaskCreate(userID, accountId, externalCalendarId, task, beforeMutation, signal, nativePlan) {
    const taskListId = googleTaskListId(externalCalendarId);
    if (!taskListId) throw new Error("Google task write requires a task list");
    return createGoogleTask(
      await getGoogleAccessToken(userID, accountId, true, undefined, signal),
      taskListId,
      task,
      { beforeMutation, signal, nativePlan },
    );
  },

  async pushTaskUpdate(
    userID,
    accountId,
    externalCalendarId,
    externalTaskId,
    task,
    ref,
    patch,
    signal,
    nativePlan,
  ) {
    const taskListId = googleTaskListId(externalCalendarId);
    if (!taskListId) throw new Error("Google task write requires a task list");
    return updateGoogleTask(
      await getGoogleAccessToken(userID, accountId, true, undefined, signal),
      taskListId,
      externalTaskId,
      task,
      ref?.etag,
      { patch, beforeMutation: ref?.beforeMutation, signal, nativePlan },
    );
  },

  async pushTaskDelete(
    userID,
    accountId,
    externalCalendarId,
    externalTaskId,
    ref,
    signal,
  ) {
    const taskListId = googleTaskListId(externalCalendarId);
    if (!taskListId) throw new Error("Google task write requires a task list");
    await deleteGoogleTask(
      await getGoogleAccessToken(userID, accountId, true, undefined, signal),
      taskListId,
      externalTaskId,
      ref?.etag,
      { beforeMutation: ref?.beforeMutation, signal },
    );
  },

  async createCalendar(userID, accountId, { name, color }) {
    const accessToken = await getGoogleAccessToken(userID, accountId);
    await assertOAuthEventWriteGrant(userID, "google", accountId);
    const res = await observedProviderFetch(`${GCAL}/calendars`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ summary: name }),
    });
    if (!res.ok) throw await googleError(res);
    const data = await res.json();
    await patchCalendarColor(accessToken!, data.id, color);
    return { externalId: data.id };
  },

  async updateCalendar(userID, accountId, externalCalendarId, { name, color }) {
    const accessToken = await getGoogleAccessToken(userID, accountId);
    const taskListId = googleTaskListId(externalCalendarId);
    if (taskListId && !(await hasOAuthTaskScope(userID, "google", accountId)))
      throw new TaskScopeMissingError();
    if (taskListId) {
      const res = await observedProviderFetch(
        `${GTASKS}/users/@me/lists/${encodeURIComponent(taskListId)}`,
        {
          method: "PATCH",
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ title: name }),
        },
      );
      if (!res.ok) throw await googleError(res);
      return;
    }
    const res = await observedProviderFetch(
      `${GCAL}/calendars/${encodeURIComponent(externalCalendarId)}`,
      {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ summary: name }),
      },
    );
    if (!res.ok) throw await googleError(res);
    await patchCalendarColor(accessToken!, externalCalendarId, color);
  },

  async deleteCalendar(userID, accountId, externalCalendarId) {
    const accessToken = await getGoogleAccessToken(userID, accountId);
    const taskListId = googleTaskListId(externalCalendarId);
    if (taskListId && !(await hasOAuthTaskScope(userID, "google", accountId)))
      throw new TaskScopeMissingError();
    const res = await observedProviderFetch(
      taskListId
        ? `${GTASKS}/users/@me/lists/${encodeURIComponent(taskListId)}`
        : `${GCAL}/calendars/${encodeURIComponent(externalCalendarId)}`,
      {
        method: "DELETE",
        headers: { Authorization: `Bearer ${accessToken}` },
      },
    );
    // 404/410 = already gone = success; primary calendars come back as 400 and bubble up.
    if (!res.ok && res.status !== 404 && res.status !== 410)
      throw await googleError(res);
  },
});
