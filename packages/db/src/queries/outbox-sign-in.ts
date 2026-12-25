import { and, eq, inArray, sql } from "drizzle-orm";
import { EventExpansionError, expandRecurringEvents } from "@musubi/calendar";
import { PROVIDER_WAIT_LIMIT_MS } from "@musubi/config";
import { EventSchema, isRecurrenceRuleLine, recurrenceLines, SyncOperationCaptureSchema } from "@musubi/types";
import { account, caldavAccounts, eventOutbox, externalCalendars, taskOutbox } from "../schema";
import type { DbTransaction } from "./calendars";
import { changedAtProvider, eventDeliveryOnlyObserves } from "./event-delivery-retry";
import type { EventOutboxRow } from "./event-outbox";
import { recordedTaskState, stoppedTaskForSignIn, TASK_SIGN_IN_STOP_CODES } from "./task-delivery-codes";
import type { TaskOutboxRow } from "./task-outbox";

type Row = EventOutboxRow | TaskOutboxRow;
/** Why an event delivery stopped for want of a working sign-in. A stop for
 * any other reason is not ended by signing in again. */
export const EVENT_SIGN_IN_STOP_CODES = ["provider-reconnect-required", "provider-permission-unknown", "provider-write-denied",
  "delivery-source-changed", "operation-source-changed"] as const;
const isEvent = (row: Row): row is EventOutboxRow => "eventID" in row;

/** The account's working sign-in, or undefined while it has none. Reads
 * without a lock: a sign-in that commits later resumes the row itself. */
async function activeSignIn(tx: DbTransaction, row: Pick<Row, "provider" | "userID" | "accountID">) {
  if (row.provider === "caldav") {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(row.accountID)) return undefined;
    const [found] = await tx.select({ id: caldavAccounts.id, updatedAt: caldavAccounts.updatedAt }).from(caldavAccounts)
      .where(and(eq(caldavAccounts.id, row.accountID), eq(caldavAccounts.userID, row.userID)));
    return found && { ...found, generation: found.updatedAt.getTime() };
  }
  const [found, ambiguous] = await tx.select({ id: account.id, updatedAt: account.updatedAt, generation: account.syncReadGeneration }).from(account)
    .where(and(eq(account.userId, row.userID), eq(account.providerId, row.provider), eq(account.accountId, row.accountID),
      eq(account.syncStatus, "active"), sql`coalesce(length(${account.refreshToken}), 0) > 0`)).limit(2);
  return ambiguous ? undefined : found;
}

/** The payload of a pinned row under the account's present sign-in, when it
 * was captured under an earlier sign-in of the same account; else undefined.
 * Only the captured sign-in changes: the operation, the version it is written
 * against and the captured calendar access and privacy stay as admitted, and
 * are checked again before any request. The predecessor proofs a task saved
 * include the old capture, so they are left out and proven again. */
export async function payloadUnderPresentSignIn<T extends Row>(tx: DbTransaction, row: T): Promise<T["payload"] | undefined> {
  const capture = SyncOperationCaptureSchema.safeParse(row.payload.operationCapture);
  if (!capture.success) return undefined;
  const signIn = await activeSignIn(tx, row);
  if (!signIn || signIn.id !== capture.data.connectionId || signIn.generation === capture.data.connectionGeneration) return undefined;
  const payload = { ...row.payload, operationCapture: { ...capture.data, connectionGeneration: signIn.generation } } as TaskOutboxRow["payload"];
  delete payload.dispatchResolution; delete payload.dispatchProjectionWitness;
  return payload as T["payload"];
}

const stoppedForSignIn = (row: Row, errorCode: string | null) => isEvent(row)
  ? (EVENT_SIGN_IN_STOP_CODES as readonly (string | null)[]).includes(errorCode) : stoppedTaskForSignIn(errorCode);

/** The provider mails people about this change: the guests of a meeting, or
 * the organizer who gets a response. */
function mailsPeople({ payload }: EventOutboxRow) {
  const occurrence = payload.graphOccurrenceContent?.baseline;
  return !!(payload.organizer || payload.rsvp || payload.graphMeetingCancellation)
    || !!occurrence && [occurrence.master, ...occurrence.instances].some(item => item.providerState?.attendees?.length !== 0);
}

/** The event of the change has ended, for a series its last occurrence. An
 * all-day event ends with its last day in UTC: it has no time zone of its own,
 * and the row does not hold the person's. West of UTC that is before the local
 * day ends, which only holds the mail. East of UTC it is up to 14 hours after,
 * when a change younger than the wait limit still goes out by itself. An event
 * whose time cannot be read counts as ended, so nobody is mailed about it
 * unasked. */
function eventIsOver(row: EventOutboxRow, now: number) {
  const parsed = EventSchema.safeParse(row.payload.event);
  if (!parsed.success) return true;
  const event = { ...parsed.data, seriesID: null, originalStart: null, isCanceled: false };
  const endless = recurrenceLines(event.recurrence ?? "").some(line => isRecurrenceRuleLine(line) && !/\b(COUNT|UNTIL)=/i.test(line));
  if (endless) return false;
  const from = new Date(now); if (event.isAllDay) from.setUTCHours(0, 0, 0, 0);
  try { return !expandRecurringEvents([event], from, new Date("9999-12-31T00:00:00Z"), { consumerTimeZone: "UTC", strict: true, maxCandidates: 50_000 }).length; }
  catch (error) { if (error instanceof EventExpansionError) return true; throw error; }
}

/** Mail that would come too late to be sent without asking. */
const lateMail = (row: EventOutboxRow, now = Date.now()) => mailsPeople(row)
  && (now - row.createdAt.getTime() > PROVIDER_WAIT_LIMIT_MS || eventIsOver(row, now));

/** Late mail that never left and waits for the person. The provider item is
 * the version the change was made against, as far as it was seen since. */
export const heldLateMail = (row: EventOutboxRow, now = Date.now()) => row.status === "blocked" && stoppedForSignIn(row, row.errorCode)
  && !row.uncertain && !eventDeliveryOnlyObserves(row, row.userID) && !changedAtProvider(row) && lateMail(row, now);

/** A held change that the person's next edit of the meeting takes along: one
 * about an event that is not over. */
export const goesWithNewerEdit = (row: EventOutboxRow, now = Date.now()) => heldLateMail(row, now) && !eventIsOver(row, now);

/** How a stopped row is queued again. A row that may have written is only
 * reconciled with what the provider holds. A row holding a version the person
 * has not seen is a conflict for them and is not queued. Late mail to people
 * waits for the person's Retry, their next edit of the meeting or their newer
 * response, unless its request was dispatched and is only checked. */
function queuedAgain(row: Row, errorCode: string | null, uncertain: boolean) {
  if (!stoppedForSignIn(row, errorCode)) return undefined;
  if (isEvent(row)) {
    if (changedAtProvider(row)) return undefined;
    const sentBefore = eventDeliveryOnlyObserves(row, row.userID), observes = uncertain || sentBefore;
    if (!sentBefore && lateMail(row)) return undefined;
    return { status: observes ? "unconfirmed" as const : "retry" as const, uncertain: observes, nextAttemptAt: sql<Date>`clock_timestamp()` };
  }
  if (row.remoteSnapshot && !uncertain) return undefined;
  return { ...recordedTaskState(uncertain ? "unconfirmed" : "retry", row.errorCode, uncertain), uncertain, nextAttemptAt: sql<Date>`clock_timestamp()` };
}

/** A delivery that is about to stop for want of a sign-in although the
 * account was signed in while it ran: it is queued again, since that sign-in
 * found nothing stopped to resume. A sign-in answers one attempt this way,
 * so a stop that remains is stored as stopped. The caller holds the calendar
 * lifecycle lock, which a sign-in excludes, and the row's own lock. */
export async function queuedAfterSignInMeanwhile(tx: DbTransaction, row: Row, errorCode: string | null, uncertain: boolean) {
  if (!stoppedForSignIn(row, errorCode)) return undefined;
  const signIn = await activeSignIn(tx, row);
  if (!signIn) return undefined;
  const capture = SyncOperationCaptureSchema.safeParse(row.payload.operationCapture);
  const meanwhile = capture.success ? signIn.id === capture.data.connectionId && signIn.generation !== capture.data.connectionGeneration
    : !!row.attemptedAt && signIn.updatedAt > row.attemptedAt;
  return meanwhile ? queuedAgain({ ...row, errorCode } as Row, errorCode, uncertain) : undefined;
}

/** Queues a row stopped under an earlier sign-in, once the account has a
 * working one. The caller holds the row's lock. */
export async function resumeStoppedRowInTransaction(tx: DbTransaction, row: Row) {
  if (row.status !== "blocked" || !await payloadUnderPresentSignIn(tx, row)) return false;
  const queued = queuedAgain(row, row.errorCode, row.uncertain);
  if (!queued) return false;
  const table = isEvent(row) ? eventOutbox : taskOutbox;
  await tx.update(table).set({ ...queued, updatedAt: new Date() }).where(eq(table.id, row.id));
  return true;
}

/** Every change of the account that stopped for want of a sign-in goes out
 * again by itself, against the version it was made against: a provider item
 * changed since then makes it a conflict, never an overwrite. A calendar that
 * was disconnected, or whose access changed, is not reached by signing in, so
 * its changes stay stopped. Late mail to people stays stopped too. The caller
 * made the sign-in in this transaction and holds the user's and its calendars'
 * lifecycle locks. */
export async function resumeOutboxAfterSignIn(tx: DbTransaction, target: { userID: string; provider: string; accountID: string }) {
  if (!await activeSignIn(tx, target)) return;
  for (const { table, supported, codes } of [
    { table: eventOutbox, supported: externalCalendars.supportsEvents, codes: EVENT_SIGN_IN_STOP_CODES },
    { table: taskOutbox, supported: externalCalendars.supportsTasks, codes: TASK_SIGN_IN_STOP_CODES },
  ]) {
    const stopped = await tx.select({ row: table, access: externalCalendars.providerAccessRevision }).from(table)
      .innerJoin(externalCalendars, and(eq(externalCalendars.id, table.externalCalendarLinkID), eq(externalCalendars.calendarID, table.calendarID),
        eq(externalCalendars.userID, table.userID), eq(externalCalendars.provider, table.provider), eq(externalCalendars.accountID, table.accountID),
        eq(externalCalendars.externalCalendarID, table.externalCalendarID), eq(externalCalendars.disabled, false), eq(supported, true)))
      .where(and(eq(table.userID, target.userID), eq(table.provider, target.provider), eq(table.accountID, target.accountID),
        eq(table.status, "blocked"), inArray(table.errorCode, [...codes])))
      .orderBy(table.id).for("update", { of: table });
    for (const { row, access } of stopped as { row: Row; access: number }[]) {
      const capture = SyncOperationCaptureSchema.safeParse(row.payload.operationCapture);
      if (capture.success && capture.data.writeGeneration !== access) continue;
      const queued = queuedAgain(row, row.errorCode, row.uncertain);
      if (queued) await tx.update(table).set({ ...queued, updatedAt: new Date() }).where(eq(table.id, row.id));
    }
  }
}
