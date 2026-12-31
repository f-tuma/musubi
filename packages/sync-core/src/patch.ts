import { instantToCivil, resolveEventTimeEdit } from "@musubi/calendar";
import type { EventTimeContentPatch, EventTimeEdit, OccurrenceStart, TaskContentPatch } from "@musubi/types";
import {
  addDuration, applyPatch, coreCivil, coreZone, exactDuration, instantOf, occurrenceKey, occurrenceOf, parseDuration, pointer, UNTITLED,
  type CoreEvent, type CoreTask, type Frame, type PatchObject, type Unmapped,
} from "./core";
import { daysOf, frameOf, identityOf, recurrenceText as eventRecurrence, timeOf, urlOf } from "./event";
import { recurrencePatch } from "./recurrence";
import { changedDates, recurrenceText as taskRecurrence, statusOf, taskFrame, type MovedDate } from "./task";

/** `patch` is the body of a core mutation; `{}` when nothing changed. Edited
 * values the core has no member for are in `unmapped`, not in `patch`. */
export type CorePatch = { patch: PatchObject; unmapped: Unmapped[] };
/** One Musubi edit: changed content fields and, when the time changed, the whole new time. */
export type EventEdit = { patch?: EventTimeContentPatch; time?: EventTimeEdit };

/** The core patch for an edit of the whole event or, with `occurrence`, of one
 * date of a series. Values equal to what the event already has are left out. */
export function eventPatch(doc: CoreEvent, edit: EventEdit, occurrence?: OccurrenceStart): CorePatch {
  const unmapped: Unmapped[] = [];
  if (edit.patch?.color !== undefined) unmapped.push({ field: "color", reason: "The core has no member for it." });
  const shown = occurrence && !isItself(doc, occurrence) ? shownDate(doc, keyOf(doc, occurrence)) : doc;
  if (edit.patch?.url !== undefined && (edit.patch.url || null) !== urlOf(shown)) unmapped.push({ field: "url", reason: "The core only reads the link of an event." });
  if (!occurrence || isItself(doc, occurrence)) {
    const time = edit.time ? timePatch(doc, edit.time) : {};
    const others = otherDates(doc);
    if (others.length && ("timeZone" in time || "showWithoutTime" in time)) {
      unmapped.push({ field: "time", reason: "The other occurrences of this invitation are identified in the time zone of this one." });
      return { patch: apart(doc, contentPatch(doc, edit), others), unmapped };
    }
    const patch = apart(doc, { ...contentPatch(doc, edit), ...time }, others);
    if (edit.patch?.recurrence !== undefined) {
      if (doc.recurrenceId !== undefined) unmapped.push(ONE_DATE);
      else Object.assign(patch, eventRecurrencePatch(doc, edit, patch, unmapped));
    }
    return { patch, unmapped };
  }
  if (edit.patch?.recurrence !== undefined) unmapped.push(ONE_DATE);
  return { patch: overridePatch(doc, keyOf(doc, occurrence), edit, unmapped), unmapped };
}
/** The other dates of a document that is an occurrence itself. */
const otherDates = (doc: CoreEvent) => doc.recurrenceId === undefined ? []
  : Object.entries(doc.recurrenceOverrides ?? {}).filter(([, override]) => override.excluded !== true);
/** `patch` for one date alone. In a document of several dates and no series the
 * others say only how they differ from this one, so they keep what it had. */
function apart(doc: CoreEvent, patch: PatchObject, others: [string, PatchObject][]): PatchObject {
  const members = [...new Set(Object.keys(patch).map(path => path.split("/")[0]!))].filter(member => member !== "start");
  const result = { ...patch };
  for (const [key, override] of others) {
    const kept = members.filter(member => !Object.keys(override).some(path => path.split("/")[0] === member))
      .map(member => [member, (doc as unknown as Record<string, unknown>)[member] ?? null] as const);
    if (kept.some(([, value]) => value === null)) result[pointer("recurrenceOverrides", key)] = { ...override, ...Object.fromEntries(kept) };
    else for (const [member, value] of kept) result[pointer("recurrenceOverrides", key, member)] = value;
  }
  return result;
}
const ONE_DATE: Unmapped = { field: "recurrence", reason: "One occurrence cannot define a series." };

/** The core patch that cancels one date of a series. */
export function cancelOccurrencePatch(doc: CoreEvent, occurrence: OccurrenceStart): CorePatch {
  if (isItself(doc, occurrence)) {
    // The document is named after its first date that is not cancelled, so the core refuses to cancel that one alone.
    if (otherDates(doc).length) return { patch: {}, unmapped: [{ field: "status", reason: "This date holds the other occurrences of the invitation." }] };
    return { patch: { status: "cancelled" }, unmapped: [] };
  }
  const key = keyOf(doc, occurrence);
  // Without a series there is nothing to exclude the date from: it goes.
  if (doc.recurrenceId !== undefined) return { patch: doc.recurrenceOverrides?.[key] ? { [pointer("recurrenceOverrides", key)]: null } : {}, unmapped: [] };
  return { patch: setOverride(doc, key, { excluded: true }), unmapped: [] };
}

/** Whether the document is that occurrence, not the series it belongs to. */
function isItself(doc: CoreEvent, occurrence: OccurrenceStart): boolean {
  const own = identityOf(doc);
  return own?.kind === occurrence.kind && own.value === occurrence.value;
}
function keyOf(doc: CoreEvent, occurrence: OccurrenceStart): string {
  const frame = frameOf(doc);
  if (!frame) throw new Error("Musubi cannot name an occurrence of a series in a zone it does not know.");
  return occurrenceKey(occurrence, frame);
}

function contentPatch(doc: CoreEvent, { patch: edited = {} }: EventEdit): PatchObject {
  const patch: PatchObject = {};
  if (edited.title !== undefined && edited.title !== (doc.title ?? UNTITLED)) patch.title = edited.title;
  setText(patch, "description", doc.description, edited.description);
  if (edited.location !== undefined) setFirst(patch, "locations", "name", "location", doc.locations, edited.location);
  return patch;
}
function setText(patch: PatchObject, member: string, before: string | undefined, after: string | null | undefined) {
  if (after !== undefined && (after || null) !== (before || null)) patch[member] = after || null;
}

/** Musubi shows the first entry of `member`; any others stay as they are. */
function setFirst(patch: PatchObject, member: string, part: string, newId: string, before: Record<string, object> | undefined, after: string | null) {
  const [first, ...others] = Object.entries(before ?? {}) as [string, Record<string, unknown>][];
  const value = after || null;
  if (value === (first?.[1][part] ?? null)) return;
  if (!first) patch[member] = { [newId]: { [part]: value } };
  else if (value !== null) patch[pointer(member, first[0], part)] = value;
  else patch[others.length ? pointer(member, first[0]) : member] = null;
}

/** Whether `edit` is the time Musubi shows of `doc`. Its wall times need not
 * give the stored length back: the clocks may repeat the hour it ends in. */
function isShownTime(doc: CoreEvent, edit: EventTimeEdit): boolean {
  const shown = timeOf(doc);
  if (!shown || shown.timeModel.kind !== edit.kind) return false;
  if (edit.kind === "all-day") return shown.start.toISOString().slice(0, 10) === edit.startDate && shown.end.toISOString().slice(0, 10) === edit.endDate;
  const model = shown.timeModel as Exclude<EventTimeEdit, { kind: "all-day" }>;
  return coreCivil(model.startLocal) === coreCivil(edit.startLocal) && coreCivil(model.endLocal) === coreCivil(edit.endLocal) &&
    (model.kind === "zoned" ? model.timeZone : null) === (edit.kind === "zoned" ? edit.timeZone : null);
}
function timePatch(doc: CoreEvent, edit: EventTimeEdit): PatchObject {
  if (isShownTime(doc, edit)) return {};
  const { start, end } = resolveEventTimeEdit(edit);
  const allDay = edit.kind === "all-day";
  const local = allDay ? `${edit.startDate}T00:00:00` : coreCivil(edit.startLocal);
  const zone = edit.kind === "zoned" ? edit.timeZone : null;
  const patch: PatchObject = {};
  if (local !== doc.start) patch.start = local;
  const timeZone = coreZone(zone, doc.timeZone);
  if (timeZone !== (doc.timeZone ?? null)) patch.timeZone = timeZone;
  // The definition of a custom zone goes with its last use.
  if (patch.timeZone !== undefined && doc.timeZones) patch.timeZones = null;
  if (allDay !== !!doc.showWithoutTime) patch.showWithoutTime = allDay;
  // The length stays as written while it still gives the end the person chose.
  const span = parseDuration(doc.duration ?? "PT0S");
  if (allDay) {
    const days = (end.getTime() - start.getTime()) / 86_400_000 + 1;
    if (daysOf(span) !== days || (span.ms && !doc.showWithoutTime)) patch.duration = `P${days}D`;
  } else if (addDuration(local, zone, span).getTime() !== end.getTime()) patch.duration = exactDuration(end.getTime() - start.getTime());
  return patch;
}

function eventRecurrencePatch(doc: CoreEvent, edit: EventEdit, patch: PatchObject, unmapped: Unmapped[]): PatchObject {
  const next = frameOf(applyPatch(doc, patch));
  const moved = ["start", "timeZone", "showWithoutTime"].some(member => member in patch);
  return textPatch(doc, frameOf(doc), next, moved, eventRecurrence(doc), edit.patch!.recurrence ?? null, unmapped);
}
function textPatch(doc: CoreEvent | CoreTask, frame: Frame | null, next: Frame | null, moved: boolean, before: string | null, after: string | null, unmapped: Unmapped[], movedDates?: MovedDate[]): PatchObject {
  // No repetition is what Musubi shows of a series it cannot place.
  if (!frame && !after) return {};
  if (!frame || !next) {
    unmapped.push({ field: "recurrence", reason: "Musubi cannot place the dates of a series in a zone it does not know." });
    return {};
  }
  return recurrencePatch(doc, before, after || null, frame, moved, unmapped, movedDates);
}

function setOverride(doc: CoreEvent, key: string, value: PatchObject): PatchObject {
  return doc.recurrenceOverrides ? { [pointer("recurrenceOverrides", key)]: value } : { recurrenceOverrides: { [key]: value } };
}

/** One date as it is now; an excluded one is what the series says of it. */
function shownDate(doc: CoreEvent, key: string): CoreEvent {
  const stored = doc.recurrenceOverrides?.[key];
  return occurrenceOf(doc, key, stored && stored.excluded !== true ? stored : {});
}

/** An edit of one date, as a change of what the series holds for that date. */
function overridePatch(doc: CoreEvent, key: string, edit: EventEdit, unmapped: Unmapped[]): PatchObject {
  const stored = doc.recurrenceOverrides?.[key];
  const before = stored && stored.excluded !== true ? stored : undefined;
  const plain = occurrenceOf(doc, key, {});
  const now = shownDate(doc, key);
  let time = edit.time ? timePatch(now, edit.time) : {};
  if ("timeZone" in time || "showWithoutTime" in time) {
    unmapped.push({ field: "time", reason: "One date has the time zone of its series, and is all day only when the series is." });
    time = {};
  }
  const changes = { ...contentPatch(now, edit), ...time };
  if (!Object.keys(changes).length) return {};
  const after = applyPatch(now, changes) as unknown as Record<string, unknown>;
  const members = [...new Set(Object.keys(changes).map(path => path.split("/")[0]!))];
  // What equals the series again is no longer the occurrence's own.
  const values = members.map(member => {
    const value = after[member] ?? null, usual = (plain as unknown as Record<string, unknown>)[member] ?? null;
    return { member, value, own: JSON.stringify(value) !== JSON.stringify(usual) };
  });
  const nested = (member: string) => Object.keys(before ?? {}).filter(path => path.startsWith(`${member}/`));
  // In a patch null takes the occurrence's own value away, so an occurrence
  // that holds "nothing" where the series has something is written whole.
  if (!before || values.some(({ member, value, own }) => (own && value === null) || nested(member).length)) {
    const whole = { ...before };
    for (const { member, value, own } of values) {
      for (const path of [member, ...nested(member)]) delete whole[path];
      if (own) whole[member] = value;
    }
    return setOverride(doc, key, whole);
  }
  return Object.fromEntries(values
    .filter(({ member, own }) => own || member in before)
    .map(({ member, value, own }) => [pointer("recurrenceOverrides", key, member), own ? value : null]));
}

/** The core patch for an edit of a task (the whole series of a repeating one). */
export function taskPatch(doc: CoreTask, edit: TaskContentPatch): CorePatch {
  const unmapped: Unmapped[] = [];
  const patch: PatchObject = {};
  if (edit.title !== undefined && edit.title !== (doc.title ?? UNTITLED)) patch.title = edit.title;
  setText(patch, "description", doc.description, edit.description);
  if (edit.status !== undefined && edit.status !== statusOf(doc)) patch.progress = edit.status;
  if (edit.completedAt !== undefined) {
    const shown = doc.progress === "completed" && doc.progressUpdated ? Date.parse(doc.progressUpdated) : null;
    if ((edit.completedAt?.getTime() ?? null) !== shown) patch.progressUpdated = edit.completedAt ? edit.completedAt.toISOString().replace(".000Z", "Z") : null;
  }
  // Musubi shows 0, or 100 when completed, for a task that states no percentage.
  // Following the new status is then no change of its own; Google refuses it.
  const percent = doc.percentComplete ?? ((edit.status ?? doc.progress) === "completed" ? 100 : 0);
  if (edit.percentComplete !== undefined && edit.percentComplete !== percent) patch.percentComplete = edit.percentComplete;
  if (edit.priority !== undefined && edit.priority !== (doc.priority ?? 0)) patch.priority = edit.priority;
  setText(patch, "relatedTo", doc.relatedTo, edit.relatedTo);
  if (edit.url !== undefined) setFirst(patch, "links", "href", "1", doc.links, edit.url);
  Object.assign(patch, taskTimePatch(doc, edit, unmapped));
  if (edit.recurrence !== undefined) {
    const moved = ["start", "due", "timeZone", "showWithoutTime"].some(member => member in patch);
    Object.assign(patch, textPatch(doc, taskFrame(doc), taskFrame(applyPatch(doc, patch)), moved, taskRecurrence(doc, taskFrame(doc)), edit.recurrence, unmapped, changedDates(doc).filter(({ key, at }) => at !== key)));
  }
  return { patch, unmapped };
}

function taskTimePatch(doc: CoreTask, edit: TaskContentPatch, unmapped: Unmapped[]): PatchObject {
  if (edit.start === undefined && edit.due === undefined && edit.isAllDay === undefined) return {};
  const timed = doc.start !== undefined || doc.due !== undefined;
  const allDay = edit.isAllDay ?? !!doc.showWithoutTime;
  const frame = taskFrame(doc);
  if (timed && !frame) {
    // Musubi shows no dates of this task, so an empty one is not an edit.
    const set = (["start", "due"] as const).filter(member => edit[member]);
    const unseen = (["start", "due"] as const).filter(member => doc[member] !== undefined && !edit[member]);
    if (!set.length && !allDay) return {};
    if (set.length && unseen.length) {
      for (const field of [...set, ...(allDay ? ["isAllDay"] : [])]) unmapped.push({ field, reason: "The other date of the task is in a zone Musubi does not know; set both." });
      return {};
    }
    edit = { ...edit, start: edit.start ?? undefined, due: edit.due ?? undefined };
  }
  // A task that had a time keeps its zone; Musubi has no other to give it.
  const zone = allDay ? null : timed && frame && !frame.allDay ? frame.zone : "UTC";
  const patch: PatchObject = {};
  let dated = false;
  for (const member of ["start", "due"] as const) {
    const edited = edit[member], kept = doc[member];
    let local: string | null;
    if (edited) local = allDay ? `${edited.toISOString().slice(0, 10)}T00:00:00` : coreCivil(instantToCivil(edited, zone ?? "UTC"));
    else if (edited === null || kept === undefined) local = null;
    else if (allDay) local = `${kept.slice(0, 10)}T00:00:00`;
    else local = coreCivil(instantToCivil(instantOf(kept, frame!.zone), zone ?? "UTC"));
    dated ||= local !== null;
    if (local !== (kept ?? null)) patch[member] = local;
  }
  if (!dated) return patch;
  const timeZone = coreZone(zone, doc.timeZone);
  if (timeZone !== (doc.timeZone ?? null)) patch.timeZone = timeZone;
  if (patch.timeZone !== undefined && doc.timeZones) patch.timeZones = null;
  if (allDay !== !!doc.showWithoutTime) patch.showWithoutTime = allDay;
  return patch;
}
