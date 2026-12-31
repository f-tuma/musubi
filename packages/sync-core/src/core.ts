import { civilToInstant, instantToCivil } from "@musubi/calendar";
import { EventTimeZoneSchema, OccurrenceStartSchema, type OccurrenceStart } from "@musubi/types";

/** RFC 8984 PatchObject: JSON pointers without the leading `/`; `null` removes. */
export type PatchObject = Record<string, unknown>;

export type CoreParticipant = {
  name?: string;
  email?: string;
  roles?: Record<string, boolean>;
  participationStatus?: string;
  expectReply?: boolean;
};
type CoreAlert = {
  trigger: { "@type": "OffsetTrigger"; offset: string; relativeTo?: string } | { "@type": "AbsoluteTrigger"; when: string };
  action?: string;
};
type CoreItem = {
  uid: string;
  title?: string;
  description?: string;
  locations?: Record<string, { name: string }>;
  start?: string;
  /** IANA name, a custom `/<id>`, or null for a floating or all-day item. */
  timeZone?: string | null;
  timeZones?: Record<string, string>;
  showWithoutTime?: boolean;
  recurrenceId?: string;
  recurrenceRules?: string[];
  excludedRecurrenceRules?: string[];
  recurrenceOverrides?: Record<string, PatchObject>;
  alerts?: Record<string, CoreAlert>;
  /** The item's own links, in the order of the provider. */
  links?: Record<string, { href: string }>;
  created?: string;
  updated?: string;
  sequence?: number;
};
/** `canonical` of an event as musubi-sync serves it (JSCalendar profile). */
export type CoreEvent = CoreItem & {
  start: string;
  duration?: string;
  recurrenceIdTimeZone?: string;
  status?: string;
  freeBusyStatus?: string;
  privacy?: string;
  participants?: Record<string, CoreParticipant>;
  /** Where to join an online meeting. */
  virtualLocations?: Record<string, { uri: string }>;
  useDefaultAlerts?: boolean;
};
/** `canonical` of a task as musubi-sync serves it. */
export type CoreTask = CoreItem & {
  due?: string;
  estimatedDuration?: string;
  progress?: string;
  progressUpdated?: string;
  percentComplete?: number;
  hidden?: boolean;
  priority?: number;
  relatedTo?: string;
  keywords?: string[];
};

/** A value the other side has no place for: `field` is a pointer into the
 * document (reading) or the name of the edited field (writing). */
export type Unmapped = { field: string; reason: string };

export const UTC = "Etc/UTC";
/** What Musubi stores for an item that has no title. */
export const UNTITLED = "(untitled)";

/** The zone Musubi stores for a core zone: null floating, undefined when
 * Musubi has no such zone (a custom one). `Z` times are "UTC" in Musubi. */
export function musubiZone(zone: string | null | undefined): string | null | undefined {
  if (zone == null) return null;
  if (zone === UTC) return "UTC";
  return EventTimeZoneSchema.safeParse(zone).success ? zone : undefined;
}
/** The core zone for a Musubi one. The name the document has for it stays. */
export const coreZone = (zone: string | null, stored: string | null | undefined) =>
  musubiZone(stored) === zone ? stored ?? null : zone === "UTC" ? UTC : zone;

/** A civil time as the core writes it, without an empty fraction. */
export const coreCivil = (civil: string) => civil.replace(/\.(\d*?)0*$/, (_, digits: string) => (digits ? `.${digits}` : ""));

/** The instant of an explicit civil time; a floating one reads as UTC, which
 * is Musubi's stored projection of floating times. */
export const instantOf = (civil: string, zone: string | null) => civilToInstant(civil, zone ?? "UTC", "explicit")!;

const DAY = 86_400_000;
export type Span = { days: number; ms: number };
const DURATION = /^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)(?:\.(\d{1,3})\d*)?S)?)?$/;

export function parseDuration(text: string): Span {
  const match = DURATION.exec(text);
  if (!match || /^PT?$|T$/.test(text)) throw new Error(`Unreadable duration in a core document: ${text}`);
  const [weeks, days, hours, minutes, seconds] = match.slice(1, 6).map(part => Number(part ?? 0));
  const fraction = Number((match[6] ?? "").padEnd(3, "0"));
  return { days: weeks! * 7 + days!, ms: ((hours! * 60 + minutes!) * 60 + seconds!) * 1000 + fraction };
}

/** RFC 5545 3.3.6: days are nominal and come first, the rest is exact. */
export function addDuration(civil: string, zone: string | null, span: Span): Date {
  if (!span.days) return new Date(instantOf(civil, zone).getTime() + span.ms);
  const later = new Date(instantOf(civil, null).getTime() + span.days * DAY).toISOString().slice(0, -1);
  return new Date(instantOf(later, zone).getTime() + span.ms);
}

export function exactDuration(ms: number): string {
  const seconds = ms / 1000;
  const part = (value: number, unit: string) => (value ? `${value}${unit}` : "");
  return `PT${part(Math.floor(seconds / 3600), "H")}${part(Math.floor(seconds / 60) % 60, "M")}${part(Number((seconds % 60).toFixed(3)), "S")}`.replace(/^PT$/, "PT0S");
}

/** When the item's occurrences are identified: by date, wall time or instant. */
export type Frame = { zone: string | null; allDay: boolean };

export function occurrenceStart(civil: string, { zone, allDay }: Frame): OccurrenceStart {
  return OccurrenceStartSchema.parse(
    allDay ? { kind: "date", value: civil.slice(0, 10) }
      : zone === null ? { kind: "floating", value: civil }
        : { kind: "instant", value: instantOf(civil, zone).toISOString() });
}

/** The `recurrenceOverrides` key of an occurrence. */
export function occurrenceKey(start: OccurrenceStart, { zone, allDay }: Frame): string {
  const kind = allDay ? "date" : zone === null ? "floating" : "instant";
  if (start.kind !== kind) throw new Error(`The occurrence is identified by ${start.kind}, its series by ${kind}.`);
  if (start.kind === "date") return `${start.value}T00:00:00`;
  return coreCivil(start.kind === "floating" ? start.value : instantToCivil(new Date(start.value), zone!));
}

export const pointer = (...segments: string[]) => segments.map(segment => segment.replace(/~/g, "~0").replace(/\//g, "~1")).join("/");

/** `doc` with `patch` applied; `doc` itself is left as it was. */
export function applyPatch<T extends object>(doc: T, patch: PatchObject): T {
  const result = structuredClone(doc) as Record<string, unknown>;
  for (const [path, value] of Object.entries(patch)) {
    const segments = path.split("/").map(segment => segment.replace(/~1/g, "/").replace(/~0/g, "~"));
    const last = segments.pop()!;
    let target = result;
    for (const segment of segments) {
      const next = target[segment];
      if (!next || typeof next !== "object" || Array.isArray(next)) throw new Error(`A core patch names a missing member: ${path}`);
      target = next as Record<string, unknown>;
    }
    if (value === null) delete target[last];
    else target[last] = structuredClone(value);
  }
  return result as T;
}

/** What the occurrence at `key` is: the series without its repetition, its
 * start at `key`, with the occurrence's own changes. */
export function occurrenceOf<T extends CoreItem>(series: T, key: string, override: PatchObject, anchor: "start" | "due" = "start"): T {
  const { recurrenceRules, excludedRecurrenceRules, recurrenceOverrides, recurrenceId, ...single } = series;
  return applyPatch({ ...single, [anchor]: key } as unknown as T, override);
}

/** The members of `doc` that hold something and are not among `known`. */
export function unknownMembers(doc: object, known: ReadonlySet<string>): Unmapped[] {
  return Object.entries(doc)
    .filter(([name, value]) => !known.has(name) && !isEmpty(value))
    .map(([name]) => ({ field: pointer(name), reason: "Musubi has no field for it." }));
}
function isEmpty(value: unknown): boolean {
  return value == null || value === false || value === 0 || value === "" ||
    (typeof value === "object" && Object.keys(value as object).length === 0);
}
