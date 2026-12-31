import type { CalendarAdapter } from "./adapter";
import { ProviderEventWriteError } from "./event_write";

/** After a read missed an event: returns only once the calendar itself answered
 * this account and still has no such event, or holds it as cancelled. A calendar
 * the account lost answers 404 for every event, so a single miss proves nothing.
 * Anything unclear throws. */
export async function assertEventAbsent(adapter: Pick<CalendarAdapter, "readCalendarVersion">, row: { userID: string; accountID: string; externalCalendarID: string }, externalEventID: string, signal?: AbortSignal) {
  if (!adapter.readCalendarVersion) throw new ProviderEventWriteError("provider-write-failed", "unconfirmed");
  const version = await adapter.readCalendarVersion(row.userID, row.accountID, row.externalCalendarID, externalEventID, signal);
  signal?.throwIfAborted();
  if (version && !(version.change.kind === "event" && version.change.data.status === "cancelled")) throw new ProviderEventWriteError("provider-conflict");
}

/** A delete the provider accepted needs no further proof. One that only met a
 * missing event settles once that event is proven absent. */
export async function assertDeleteAbsence(adapter: Pick<CalendarAdapter, "readCalendarVersion">, row: { userID: string; accountID: string; externalCalendarID: string; externalEventID: string | null },
  provider: { kind: string; status?: number }, signal: AbortSignal) {
  if (provider.kind === "accepted" && provider.status !== 404 && provider.status !== 410) return;
  await assertEventAbsent(adapter, row, row.externalEventID!, signal);
}
