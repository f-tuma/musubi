import { logger } from "@musubi/config";
import {
  discardEventChange, EventDiscardError, prepareEventDiscard, readGraphFamilyContext,
  type EventDiscardRead, type EventDiscardResult, type PreparedEventDiscard,
} from "@musubi/db";
import type { CalendarAdapter } from "./adapter";
import { withDeliveryDeadline } from "./delivery_policy";
import { getAdapter } from "./engine";
import { eventResourceObservation, graphFamilyObservation, toEventValues } from "./event_projection";
import { describeSyncWorkFailure } from "./work_failure";

type AdapterFor = (provider: string) => CalendarAdapter | null;

/** Drops one unsent change of an event and shows what the calendar holds. The
 * calendar is read first and never written. null: it was already discarded. */
export async function discardUnsentEventChange(userID: string, eventID: string, operationID: string, expectedRevision: number,
  adapterFor: AdapterFor = getAdapter): Promise<(EventDiscardResult & { calendarID: string }) | null> {
  const prepared = await prepareEventDiscard(userID, eventID, operationID, expectedRevision);
  if (!prepared) return null;
  try {
    const adapter = adapterFor(prepared.plan.row.provider);
    if (!adapter) throw new EventDiscardError("unavailable");
    const read = await withDeliveryDeadline(signal => readCalendarVersion(adapter, prepared, signal));
    return { ...await discardEventChange(prepared, read), calendarID: prepared.plan.row.calendarID };
  } catch (error) {
    if (error instanceof EventDiscardError) throw error;
    // Never log the raw error: a database error holds the event's content.
    logger.warn("sync.event.discard_failed", describeSyncWorkFailure(error, { phase: "execute", family: "event-delivery" }).fields);
    throw new EventDiscardError("unavailable");
  }
}

/** Reads what the plan asks for. Anything unclear throws. */
async function readCalendarVersion(adapter: CalendarAdapter, { plan, color }: PreparedEventDiscard, signal: AbortSignal): Promise<EventDiscardRead> {
  const { row, event, address } = plan, source = [row.userID, row.accountID, row.externalCalendarID] as const;
  if (plan.read === "none") return { kind: "absent" };
  if (plan.read === "absence") {
    if (!adapter.findCreatedEvent) throw new EventDiscardError("unavailable");
    if (await adapter.findCreatedEvent(...source, { operationID: row.id, signal, proveAbsence: true })) throw new EventDiscardError("stale");
    return { kind: "absent" };
  }
  if (plan.read === "family") {
    if (!adapter.readGraphFamily) throw new EventDiscardError("unavailable");
    const context = await readGraphFamilyContext({ userID: row.userID, accountID: row.accountID, calendarID: row.calendarID, externalMasterID: address! }, row.id);
    const mapping = context.mappings.find(value => value.eventID === context.root.id)!;
    const native = await adapter.readGraphFamily(...source, { ...context.root, calendars: [row.calendarID] },
      { externalEventId: mapping.externalEventID, icalUid: mapping.icalUid, etag: mapping.etag }, signal);
    if (!native) throw new EventDiscardError("unavailable");
    return { kind: "family", context, observation: graphFamilyObservation(native, color) };
  }
  if (!adapter.readCalendarVersion) throw new EventDiscardError("unavailable");
  const version = await adapter.readCalendarVersion(...source, address!, signal);
  if (!version) {
    // A missing occurrence says nothing about its series.
    if (event.seriesID && row.provider !== "caldav") throw new EventDiscardError("unavailable");
    return { kind: "gone" };
  }
  if (version.change.kind === "event-resource")
    return { kind: "resource", resourceID: version.change.externalId, observations: version.change.events.map(item => eventResourceObservation(item, color)) };
  const { data } = version.change;
  if (data.status === "cancelled") return { kind: "gone" };
  return {
    kind: "event", externalID: data.externalId, values: toEventValues(data, color), etag: data.etag ?? null, icalUid: data.icalUid ?? null,
    creationOperationID: data.creationOperationID, providerOccurrence: data.providerOccurrence, providerState: data.providerState,
    reminderTimeEvidence: data.reminderTimeEvidence, sourceSeriesID: data.sourceSeriesID, followsSeries: version.followsSeries ?? false,
    time: data.timeModel ? { timeModel: data.timeModel, externalSeriesID: data.externalSeriesID, originalStart: data.originalStart, isCanceled: data.isCanceled } : undefined,
  };
}
