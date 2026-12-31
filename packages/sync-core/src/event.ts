import { instantToCivil } from "@musubi/calendar";
import type { EventTimeModel, OccurrenceStart } from "@musubi/types";
import {
  addDuration, instantOf, musubiZone, occurrenceOf, occurrenceStart, parseDuration, pointer, UNTITLED, unknownMembers,
  type CoreEvent, type CoreParticipant, type Frame, type Span, type Unmapped,
} from "./core";
import { dateLine } from "./recurrence";

export type MusubiTime = { start: Date; end: Date; isAllDay: boolean; timeModel: EventTimeModel };
export type MusubiPerson = { address: string | null; name: string | null };
/** Role and response keep the words of the core: `chair`, `attendee`,
 * `optional`, `informational`; `accepted`, `needs-action` and so on. */
export type MusubiAttendee = MusubiPerson & { role: string; response: string };
export type MusubiReminder = { action: string; relativeTo: "start" | "end"; offset: string } | { action: string; at: Date };
export type MusubiEvent = {
  icalUid: string;
  title: string;
  description: string | null;
  location: string | null;
  /** The link to join the online meeting, else the event's own link. */
  url: string | null;
  /** null when Musubi has no such time zone; `unmapped` then says so. */
  time: MusubiTime | null;
  /** RRULE, EXRULE, EXDATE and RDATE lines; null for a single event. */
  recurrence: string | null;
  /** Which occurrence of a series this is; null for the event itself. */
  originalStart: OccurrenceStart | null;
  isCanceled: boolean;
  status: string;
  organizer: MusubiPerson | null;
  attendees: MusubiAttendee[];
  availability: string;
  privacy: string;
  reminders: { useDefault: boolean; list: MusubiReminder[] };
};
export type MusubiEventRead = {
  /** null when the document holds only occurrences: an invitation to some
   * dates of a series, or an occurrence the provider keeps on its own. */
  event: MusubiEvent | null;
  /** The occurrences with content of their own. */
  occurrences: MusubiEvent[];
  unmapped: Unmapped[];
};

const KNOWN: ReadonlySet<string> = new Set([
  "uid", "title", "description", "locations", "start", "duration", "timeZone", "timeZones", "showWithoutTime",
  "recurrenceId", "recurrenceIdTimeZone", "recurrenceRules", "excludedRecurrenceRules", "recurrenceOverrides",
  "status", "freeBusyStatus", "privacy", "participants", "alerts", "useDefaultAlerts",
  "virtualLocations", "links",
  // Bookkeeping of the core and the provider, not content (see README).
  "created", "updated", "sequence",
]);
const NO_ZONE = "Musubi stores IANA time zones only; this one is defined by the event itself.";

/** What Musubi shows of a core event. `master` is the series of an occurrence
 * the provider keeps on its own: a cancelled one carries only its identity. */
export function eventFromCore(doc: CoreEvent, master?: CoreEvent): MusubiEventRead {
  const unmapped: Unmapped[] = [];
  if (doc.recurrenceId === undefined) {
    const { event, occurrences } = series(doc, unmapped);
    return { event, occurrences, unmapped };
  }
  const own = doc.status === "cancelled" && master ? { ...doc, title: master.title, duration: master.duration } : doc;
  const identity = identityOf(doc, master);
  if (!identity) unmapped.push({ field: "recurrenceIdTimeZone", reason: NO_ZONE });
  const first: MusubiEvent = { ...fields(own, "", unmapped), originalStart: identity };
  return { event: null, occurrences: [first, ...changed(doc, unmapped)], unmapped };
}

/** Which occurrence a document of its own is; null in a zone Musubi does not know. */
export function identityOf(doc: CoreEvent, master?: CoreEvent): OccurrenceStart | null {
  const zone = musubiZone(doc.recurrenceIdTimeZone);
  if (doc.recurrenceId === undefined || zone === undefined) return null;
  // Without a zone the series is all-day or floating, and only a floating
  // occurrence can belong to a floating one.
  const allDay = zone === null && (master?.showWithoutTime ?? (!!doc.showWithoutTime || doc.timeZone != null));
  return occurrenceStart(doc.recurrenceId, { zone, allDay });
}

export const frameOf = (doc: CoreEvent): Frame | null => {
  if (doc.showWithoutTime) return { zone: null, allDay: true };
  const zone = musubiZone(doc.timeZone);
  return zone === undefined ? null : { zone, allDay: false };
};

/** The recurrence text of a series; null for a single event and for a series
 * in a zone Musubi does not know, whose dates it cannot place. */
export function recurrenceText(doc: CoreEvent): string | null {
  const frame = frameOf(doc);
  if (!frame) return null;
  const own = Object.entries(doc.recurrenceOverrides ?? {});
  const lines = [
    ...(doc.recurrenceRules ?? []).map(rule => `RRULE:${rule}`),
    ...(doc.excludedRecurrenceRules ?? []).map(rule => `EXRULE:${rule}`),
    ...own.flatMap(([key, override]) =>
      override.excluded === true ? [dateLine("EXDATE", key, frame, "zoned")]
        : Object.keys(override).length ? [] : [dateLine("RDATE", key, frame, "zoned")]),
  ];
  // Occurrences with content of their own are rows, not lines. Where nothing
  // else repeats the event, their dates still make it a series.
  return (lines.length ? lines : own.map(([key]) => dateLine("RDATE", key, frame, "zoned"))).join("\n") || null;
}

function series(doc: CoreEvent, unmapped: Unmapped[]) {
  const event = fields(doc, "", unmapped);
  event.recurrence = recurrenceText(doc);
  if ((doc.recurrenceRules?.length ?? 0) > 1)
    unmapped.push({ field: "recurrenceRules", reason: "Musubi expands a series with one rule only." });
  if (doc.excludedRecurrenceRules?.length)
    unmapped.push({ field: "excludedRecurrenceRules", reason: "Musubi does not expand rules of excluded dates." });
  if (doc.recurrenceRules?.length && !event.recurrence)
    unmapped.push({ field: "recurrenceRules", reason: NO_ZONE });
  if (event.recurrence && event.time?.timeModel.kind === "zoned" && parseDuration(doc.duration ?? "PT0S").days)
    unmapped.push({ field: "duration", reason: "Musubi repeats a length in hours; a day of this one follows the clock changes." });
  return { event, occurrences: changed(doc, unmapped) };
}

/** The occurrences of `doc` that have content of their own. */
function changed(doc: CoreEvent, unmapped: Unmapped[]): MusubiEvent[] {
  const frame = frameOf(doc);
  if (!frame) {
    if (Object.keys(doc.recurrenceOverrides ?? {}).length) unmapped.push({ field: "recurrenceOverrides", reason: NO_ZONE });
    return [];
  }
  return Object.entries(doc.recurrenceOverrides ?? {})
    // An invitation to some dates has no text for its dates: each is an occurrence.
    .filter(([, override]) => override.excluded !== true && (doc.recurrenceId !== undefined || Object.keys(override).length))
    .map(([key, override]) => ({
      ...fields(occurrenceOf(doc, key, override), pointer("recurrenceOverrides", key), unmapped, doc),
      originalStart: occurrenceStart(key, frame),
    }));
}

/** The content of one event or occurrence. `series` is what the reports of an
 * occurrence need not repeat. */
function fields(doc: CoreEvent, at: string, unmapped: Unmapped[], series?: CoreEvent): MusubiEvent {
  const report = (field: string, reason: string) => unmapped.push({ field: at ? `${at}/${field}` : field, reason });
  const inherited = (member: keyof CoreEvent) => !!series && JSON.stringify(series[member]) === JSON.stringify(doc[member]);
  for (const { field, reason } of unknownMembers(doc, KNOWN)) if (!inherited(field as keyof CoreEvent)) report(field, reason);

  const [location, ...otherLocations] = Object.entries(doc.locations ?? {});
  if (!inherited("locations")) for (const [id] of otherLocations) report(pointer("locations", id), "Musubi shows one location.");

  for (const { member, id } of linksOf(doc).slice(1)) if (!inherited(member)) report(pointer(member, id), "Musubi shows one link.");

  const people = Object.entries(doc.participants ?? {});
  const attendees = people.flatMap(([id, participant]) => {
    const { roles, unknown } = rolesOf(participant);
    if (!inherited("participants")) {
      for (const role of unknown) report(pointer("participants", id, "roles", role), "Musubi does not know this role.");
      if (participant.expectReply) report(pointer("participants", id, "expectReply"), "Musubi has no field for it.");
    }
    // An organizer is an attendee only when the event says so.
    return roles.length || !participant.roles?.owner
      ? [{ ...person(id, participant), role: roles[0] ?? "attendee", response: participant.participationStatus ?? "needs-action" }] : [];
  });
  const owners = people.filter(([, participant]) => participant.roles?.owner);
  if (!inherited("participants")) for (const [id] of owners.slice(1)) report(pointer("participants", id), "Musubi shows one organizer.");

  return {
    icalUid: doc.uid,
    title: doc.title ?? UNTITLED,
    description: doc.description || null,
    location: location?.[1].name ?? null,
    url: urlOf(doc),
    time: timeOf(doc, report),
    recurrence: null,
    originalStart: null,
    isCanceled: doc.status === "cancelled",
    status: doc.status ?? "confirmed",
    organizer: owners[0] ? person(...owners[0]) : null,
    attendees,
    availability: doc.freeBusyStatus ?? "busy",
    privacy: doc.privacy ?? "public",
    reminders: {
      useDefault: doc.useDefaultAlerts ?? false,
      list: Object.values(doc.alerts ?? {}).map(({ action = "display", trigger }) => trigger["@type"] === "AbsoluteTrigger"
        ? { action, at: new Date(trigger.when) }
        : { action, relativeTo: trigger.relativeTo === "end" ? "end" : "start", offset: trigger.offset }),
    },
  };
}

const linksOf = (doc: CoreEvent) => [
  ...Object.entries(doc.virtualLocations ?? {}).map(([id, { uri }]) => ({ member: "virtualLocations" as const, id, url: uri })),
  ...Object.entries(doc.links ?? {}).map(([id, { href }]) => ({ member: "links" as const, id, url: href })),
];
/** The one link Musubi shows of an event. */
export const urlOf = (doc: CoreEvent) => linksOf(doc)[0]?.url ?? null;

const ROLES = ["chair", "optional", "informational", "attendee"];
function rolesOf(participant: CoreParticipant) {
  const held = Object.entries(participant.roles ?? {}).filter(([, holds]) => holds).map(([role]) => role);
  return { roles: ROLES.filter(role => held.includes(role)), unknown: held.filter(role => role !== "owner" && !ROLES.includes(role)) };
}
/** The core names a participant without an e-mail after its address (such as
 * `urn:uuid:...`), and one without any address by these. */
const NAMELESS = /^(attendee-\d+|organizer)$/;
const person = (id: string, { email, name }: CoreParticipant): MusubiPerson => ({ address: email || (NAMELESS.test(id) ? null : id), name: name || null });

/** The days an all-day event takes up. */
export const daysOf = ({ days, ms }: Span) => Math.max(1, days + Math.ceil(ms / 86_400_000));

export function timeOf(doc: CoreEvent, report: (field: string, reason: string) => void = () => {}): MusubiTime | null {
  const duration = parseDuration(doc.duration ?? "PT0S");
  if (doc.showWithoutTime) {
    if (duration.ms || !doc.start.endsWith("T00:00:00")) report("duration", "Musubi stores an all-day event in whole days.");
    if (doc.timeZone != null) report("timeZone", "Musubi stores no zone for an all-day event.");
    const start = new Date(`${doc.start.slice(0, 10)}T00:00:00.000Z`);
    // Musubi's end is the last day itself.
    return { start, end: new Date(start.getTime() + (daysOf(duration) - 1) * 86_400_000), isAllDay: true, timeModel: { kind: "all-day" } };
  }
  const zone = musubiZone(doc.timeZone);
  if (zone === undefined) {
    report("timeZone", NO_ZONE);
    return null;
  }
  // The instants stay exact: a wall time cannot name the second pass of an
  // hour that the clocks repeat.
  const start = instantOf(doc.start, zone), end = addDuration(doc.start, zone, duration);
  const local = { startLocal: civil(doc.start), endLocal: instantToCivil(end, zone ?? "UTC") };
  return { start, end, isAllDay: false, timeModel: zone === null ? { kind: "floating", ...local } : { kind: "zoned", timeZone: zone, ...local } };
}
const civil = (text: string) => { const [seconds, fraction = ""] = text.split("."); return `${seconds}.${fraction.slice(0, 3).padEnd(3, "0")}`; };
