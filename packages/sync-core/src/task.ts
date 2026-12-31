import type { Task } from "@musubi/types";
import {
  instantOf, musubiZone, occurrenceOf, pointer, UNTITLED, unknownMembers,
  type CoreTask, type Frame, type PatchObject, type Unmapped,
} from "./core";
import { dateLine } from "./recurrence";

export type MusubiTask = Required<Pick<Task, "title" | "status" | "isAllDay" | "percentComplete" | "priority" | "sequence">> & {
  icalUid: string;
  description: string | null;
  start: Date | null;
  due: Date | null;
  completedAt: Date | null;
  recurrence: string | null;
  relatedTo: string | null;
  url: string | null;
};
export type MusubiTaskRead = { task: MusubiTask; unmapped: Unmapped[] };

const KNOWN: ReadonlySet<string> = new Set([
  "uid", "title", "description", "start", "due", "timeZone", "timeZones", "showWithoutTime", "progress", "progressUpdated",
  "percentComplete", "priority", "relatedTo", "recurrenceRules", "excludedRecurrenceRules", "recurrenceOverrides", "sequence", "links",
  // Bookkeeping of the core and the provider, not content (see README).
  "created", "updated",
]);
const STATUSES: ReadonlySet<string> = new Set<Task["status"]>(["needs-action", "in-process", "completed", "cancelled"]);
const isStatus = (value: string): value is Task["status"] => STATUSES.has(value);

/** The status Musubi shows; one it does not know is an open task. */
export const statusOf = ({ progress = "needs-action" }: CoreTask): Task["status"] => isStatus(progress) ? progress : "needs-action";

/** The clock the times of `doc` are on; null for a zone Musubi does not know. */
export function taskFrame(doc: CoreTask): Frame | null {
  if (doc.showWithoutTime) return { zone: null, allDay: true };
  const zone = musubiZone(doc.timeZone);
  return zone === undefined ? null : { zone, allDay: false };
}

/** What Musubi shows of a core task. */
export function taskFromCore(doc: CoreTask): MusubiTaskRead {
  const unmapped = unknownMembers(doc, KNOWN);
  const [link, ...otherLinks] = Object.entries(doc.links ?? {});
  for (const [id] of otherLinks) unmapped.push({ field: pointer("links", id), reason: "Musubi shows one link." });
  const frame = taskFrame(doc);
  const timed = doc.start !== undefined || doc.due !== undefined;
  if (timed && !frame) unmapped.push({ field: "timeZone", reason: "Musubi stores IANA time zones only; this one is defined by the task itself." });
  // A Musubi task holds instants without a zone.
  else if (timed && !doc.showWithoutTime && frame!.zone !== "UTC")
    unmapped.push({ field: "timeZone", reason: frame!.zone === null ? "Musubi has no floating task; its wall time is read as UTC." : "Musubi shows the instant, not the zone it was set in." });
  const date = (civil: string | undefined) => civil === undefined || !frame ? null : instantOf(frame.allDay ? `${civil.slice(0, 10)}T00:00:00` : civil, frame.zone);

  const progress = doc.progress ?? "needs-action";
  if (!isStatus(progress)) unmapped.push({ field: "progress", reason: `Musubi has no task status "${progress}".` });
  const completed = progress === "completed";
  if (doc.progressUpdated && !completed) unmapped.push({ field: "progressUpdated", reason: "Musubi keeps this time for a completed task only." });
  return {
    task: {
      icalUid: doc.uid,
      title: doc.title ?? UNTITLED,
      description: doc.description || null,
      status: statusOf(doc),
      start: date(doc.start),
      due: date(doc.due),
      isAllDay: timed && !!doc.showWithoutTime,
      completedAt: completed && doc.progressUpdated ? new Date(doc.progressUpdated) : null,
      percentComplete: doc.percentComplete ?? (completed ? 100 : 0),
      priority: doc.priority ?? 0,
      recurrence: recurrenceText(doc, frame, unmapped),
      relatedTo: doc.relatedTo ?? null,
      url: link?.[1].href ?? null,
      sequence: doc.sequence ?? 0,
    },
    unmapped,
  };
}

/** An occurrence the core stores under `key` that is at `at` now; `own` is what
 * it has besides its time. */
export type MovedDate = { key: string; at: string; own: PatchObject };
export function changedDates(doc: CoreTask): MovedDate[] {
  const anchor = doc.start === undefined ? "due" : "start";
  const lag = (from?: string, to?: string) => from && to ? instantOf(to, null).getTime() - instantOf(from, null).getTime() : null;
  return Object.entries(doc.recurrenceOverrides ?? {})
    .filter(([, override]) => override.excluded !== true && Object.keys(override).length)
    .map(([key, override]) => {
      const occurrence = occurrenceOf(doc, key, override, anchor), at = occurrence[anchor] ?? key;
      const isTime = (member: string) => member === anchor || (member === "due" && lag(at, occurrence.due) === lag(doc.start, doc.due));
      return { key, at, own: Object.fromEntries(Object.entries(override).filter(([member]) => !isTime(member))) };
    });
}

/** Musubi has no occurrence of a task with content of its own. One that moved
 * is an excluded and an added date; anything else of it is reported. */
export function recurrenceText(doc: CoreTask, frame: Frame | null, unmapped: Unmapped[] = []): string | null {
  const rules = [...(doc.recurrenceRules ?? []).map(rule => `RRULE:${rule}`), ...(doc.excludedRecurrenceRules ?? []).map(rule => `EXRULE:${rule}`)];
  const overrides = Object.entries(doc.recurrenceOverrides ?? {});
  if (!rules.length && !overrides.length) return null;
  if ((doc.recurrenceRules?.length ?? 0) > 1) unmapped.push({ field: "recurrenceRules", reason: "Musubi expands a series with one rule only." });
  if (doc.excludedRecurrenceRules?.length) unmapped.push({ field: "excludedRecurrenceRules", reason: "Musubi does not expand rules of excluded dates." });
  if (!frame) {
    unmapped.push({ field: rules.length ? "recurrenceRules" : "recurrenceOverrides", reason: "Musubi cannot place the dates of a series in a zone it does not know." });
    return null;
  }
  const line = (name: "EXDATE" | "RDATE", civil: string) => dateLine(name, civil, frame, "utc");
  const changed = new Map(changedDates(doc).map(date => [date.key, date]));
  const excluded = new Set(overrides.filter(([key, override]) => override.excluded === true || (changed.get(key)?.at ?? key) !== key).map(([key]) => key));
  const dates = overrides.flatMap(([key, override]) => {
    if (override.excluded === true) return [line("EXDATE", key)];
    const { at, own } = changed.get(key) ?? {};
    if (!at) return [line("RDATE", key)];
    for (const member of Object.keys(own!))
      unmapped.push({ field: `${pointer("recurrenceOverrides", key)}/${member}`, reason: "Musubi has no occurrence of a task with content of its own." });
    if (at !== key && excluded.has(at)) unmapped.push({ field: pointer("recurrenceOverrides", key), reason: "Musubi does not draw a date moved to a day that is itself excluded or moved." });
    return at === key ? [] : [line("EXDATE", key), line("RDATE", at)];
  });
  return [...rules, ...dates].join("\n") || null;
}
