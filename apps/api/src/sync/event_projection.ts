import type { ExternalEventResourceObservation, GraphFamilyObservation } from "@musubi/db";
import type { CalendarAdapter, NormalizedEvent } from "./adapter";

/** The column values a pull stores for one event. The organizer is never null
 * there, and the colour is the calendar's. */
export function toEventValues(n: NormalizedEvent, calColor: string) {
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

/** One component of a complete CalDAV resource. */
export function eventResourceObservation(event: NormalizedEvent, calColor: string): ExternalEventResourceObservation {
  if (!event.timeModel || !event.icalUid) throw new Error("Resource observation requires a time model and UID.");
  return { providerState: event.providerState, externalId: event.externalId, values: toEventValues(event, calColor), etag: event.etag ?? null, icalUid: event.icalUid,
    time: { timeModel: event.timeModel, externalSeriesID: event.externalSeriesID, originalStart: event.originalStart, isCanceled: event.isCanceled } };
}

/** A complete Outlook series as the family replacement takes it. */
export function graphFamilyObservation(native: NonNullable<Awaited<ReturnType<NonNullable<CalendarAdapter["readGraphFamily"]>>>>, calColor: string): GraphFamilyObservation {
  const project = (event: NormalizedEvent): GraphFamilyObservation["master"] => {
    if (!event.timeModel || !event.icalUid || !event.providerState) throw new Error("Incomplete Graph family projection.");
    return { creationOperationID: event.creationOperationID, externalID: event.externalId, icalUid: event.icalUid, etag: event.etag ?? null, providerState: event.providerState,
      values: { ...toEventValues(event, calColor), timeModel: event.timeModel } };
  };
  return { master: project(native.master), instances: native.instances.map(value => {
    if (!value.originalStart) throw new Error("Missing Graph original identity.");
    return { ...project(value), originalStart: value.originalStart };
  }), cancelled: native.cancelled };
}
