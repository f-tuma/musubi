import { and, eq, sql } from "drizzle-orm";
import { SyncOperationCaptureSchema } from "@musubi/types";
import { account, caldavAccounts, eventOutbox, externalCalendars, taskOutbox } from "../schema";
import type { DbTransaction } from "./calendars";
import type { EventOutboxRow } from "./event-outbox";
import type { TaskOutboxRow } from "./task-outbox";
import { resumeStoppedRowInTransaction } from "./outbox-sign-in";
import { decodeEventOutboxOperation, decodeTaskOutboxOperation } from "./outbox-operation";

type Target = Pick<EventOutboxRow, "calendarID" | "externalCalendarLinkID" | "provider" | "userID" | "accountID" | "externalCalendarID">;
const retirementCode = "superseded-admission-generation";
const own = (value: object, key: string) => Object.prototype.hasOwnProperty.call(value, key);

/** `unsent` lists the event fields a row retired just now had still to write;
 * null means the whole event. It is absent where nothing is left to carry: a
 * row retired earlier, a task (every task write holds the whole task), and a
 * privacy retirement, whose content must not reach another write. */
export type RetiredOutboxRow = { id: string; action: "create" | "update" | "delete"; unsent?: string[] | null };

/** A source/connection change cannot erase a possible remote effect. In
 * particular, an attempting row is unsafe even after its lease expires and even
 * if an old writer left uncertain=false. Saved dispatch/read evidence also
 * remains a causal barrier. No payload or native evidence is rewritten here.
 */
function hasNoEffectEvidence(row: EventOutboxRow | TaskOutboxRow, alreadyRetired = false) {
  if (row.uncertain || row.resultRef !== null || row.remoteSnapshot !== null ||
      row.leaseToken !== null || row.leaseUntil !== null || own(row.payload, "dispatchProjection") ||
      "personalReadRecovery" in row && row.personalReadRecovery !== null) return false;
  if (alreadyRetired) return row.status === "cancelled" && row.errorCode === retirementCode;
  return ["blocked", "not-written", "retry"].includes(row.status) || row.status === "pending" && row.attempts === 0;
}

/** Caller holds the canonical/lifecycle admission locks. Take the same short
 * source/connection SHARE fence as admission, then lock candidate receipts so
 * a claim cannot race their retirement. No HTTP or ambient grant mutation.
 * An inactive connection is still an incarnation; authority is checked later
 * by dispatch and ACK, not inferred by this local no-effect retirement.
 * A new sign-in of the same account is no source change: its row stays the
 * predecessor and, if it had stopped for want of that sign-in, is queued again.
 */
export async function retireKnownUnwrittenOutboxInTransaction(tx: DbTransaction, target: Target,
  object: { kind: "event" | "task"; id: string; privacyEpoch: string }) {
  const [source] = await tx.select().from(externalCalendars).where(and(
    eq(externalCalendars.id, target.externalCalendarLinkID), eq(externalCalendars.calendarID, target.calendarID),
    eq(externalCalendars.provider, target.provider), eq(externalCalendars.userID, target.userID),
    eq(externalCalendars.accountID, target.accountID), eq(externalCalendars.externalCalendarID, target.externalCalendarID),
  )).for("share");
  if (!source) return [];
  let connection: { id: string } | undefined;
  if (target.provider === "caldav") {
    // Only this physical credential table uses UUIDs. Legacy source/portable
    // locator keys remain opaque; without a physical account key there is no
    // connection-incarnation proof to derive, so retain the causal history.
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(target.accountID)) return [];
    const [row] = await tx.select({ id: caldavAccounts.id }).from(caldavAccounts)
      .where(and(eq(caldavAccounts.id, target.accountID), eq(caldavAccounts.userID, target.userID))).for("share");
    connection = row;
  } else if (target.provider === "google" || target.provider === "microsoft") {
    const [row] = await tx.select({ id: account.id }).from(account)
      .where(and(eq(account.userId, target.userID), eq(account.providerId, target.provider), eq(account.accountId, target.accountID))).for("share");
    connection = row;
  }
  if (!connection) return [];
  const table = object.kind === "event" ? eventOutbox : taskOutbox;
  const rows = await tx.select().from(table).where(and(
    eq(object.kind === "event" ? eventOutbox.eventID : taskOutbox.taskID, object.id),
    eq(table.calendarID, target.calendarID), eq(table.externalCalendarLinkID, target.externalCalendarLinkID),
    eq(table.provider, target.provider), eq(table.userID, target.userID), eq(table.accountID, target.accountID),
    eq(table.externalCalendarID, target.externalCalendarID),
    sql`(${table.status} in ('pending', 'blocked', 'not-written', 'retry') or
      (${table.status} = 'cancelled' and ${table.errorCode} = ${retirementCode}))`,
  )).orderBy(table.id).for("update");
  const retired: RetiredOutboxRow[] = [];
  for (const candidate of rows) {
    const row = candidate as EventOutboxRow | TaskOutboxRow;
    const decoded = object.kind === "event" ? decodeEventOutboxOperation(row as EventOutboxRow) : decodeTaskOutboxOperation(row as TaskOutboxRow);
    if (decoded.kind !== "pinned-v1") continue; // Unknown and legacy formats never acquire this proof.
    const capture = SyncOperationCaptureSchema.safeParse(row.payload.operationCapture);
    if (!capture.success || capture.data.sourceId !== source.id) continue;
    if (row.status === "cancelled") {
      if (hasNoEffectEvidence(row, true)) retired.push({ id: row.id, action: row.action });
      continue;
    }
    const samePrivacy = capture.data.privacyEpoch === object.privacyEpoch;
    if (capture.data.writeGeneration === source.providerAccessRevision && samePrivacy && capture.data.connectionId === connection.id) {
      await resumeStoppedRowInTransaction(tx, row);
      continue;
    }
    if (!hasNoEffectEvidence(row)) continue;
    await tx.update(table).set({ status: "cancelled", errorCode: retirementCode, updatedAt: new Date() }).where(eq(table.id, row.id));
    const patch = "eventID" in row ? row.payload.patch : undefined;
    retired.push({ id: row.id, action: row.action,
      ...(object.kind === "event" && row.action === "update" && samePrivacy ? { unsent: patch ? Object.keys(patch) : null } : {}) });
  }
  return retired;
}
