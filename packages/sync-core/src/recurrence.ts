import { instantToCivil } from "@musubi/calendar";
import { recurrenceLines, recurrenceRuleValue } from "@musubi/types";
import type { MovedDate } from "./task";
import { coreCivil, instantOf, pointer, type Frame, type PatchObject, type Unmapped } from "./core";

/** `utc` writes the dates of a zoned series as instants, which is the only
 * form the expansion of a task reads. */
type DateForm = "zoned" | "utc";
const compact = (civil: string) => civil.slice(0, 19).replace(/[-:]/g, "");

export function dateLine(name: "EXDATE" | "RDATE", civil: string, { zone, allDay }: Frame, form: DateForm): string {
  if (allDay) return `${name};VALUE=DATE:${compact(civil).slice(0, 8)}`;
  if (zone === null) return `${name}:${compact(civil)}`;
  if (zone === "UTC") return `${name}:${compact(civil)}Z`;
  return form === "utc"
    ? `${name}:${compact(instantOf(civil, zone).toISOString())}Z`
    : `${name};TZID=${zone}:${compact(civil)}`;
}

type Parsed = { rules: string[]; excludedRules: string[]; excluded: Set<string>; added: Set<string> };

/** Musubi's recurrence text in core terms: the dates are `recurrenceOverrides` keys. */
function parse(text: string | null, frame: Frame, unmapped: Unmapped[]): Parsed {
  const result: Parsed = { rules: [], excludedRules: [], excluded: new Set(), added: new Set() };
  for (const line of recurrenceLines(text ?? "")) {
    const rule = recurrenceRuleValue(line) ?? /^EXRULE:(.*)$/i.exec(line)?.[1];
    if (rule !== undefined) {
      const value = rule.split(";").filter(Boolean).join(";");
      // RFC 5545 3.3.10: the end of an all-day series is a date.
      (/^EXRULE:/i.test(line) ? result.excludedRules : result.rules)
        .push(frame.allDay ? value.replace(/UNTIL=(\d{8})T\d{6}Z?/i, "UNTIL=$1") : value);
      continue;
    }
    const match = /^(EXDATE|RDATE)((?:;[^:]+)*):(.+)$/i.exec(line);
    const keys = match?.[3]!.split(",").map(value => dateKey(value, match[2]!, frame));
    if (!match || keys!.some(key => key === null)) unmapped.push({ field: "recurrence", reason: `The core cannot hold this line in this series: ${line}` });
    else for (const key of keys!) result[/^EX/i.test(match[1]!) ? "excluded" : "added"].add(key!);
  }
  return result;
}

function dateKey(value: string, parameters: string, { zone, allDay }: Frame): string | null {
  const match = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z?))?$/i.exec(value);
  if (!match) return null;
  const [, year, month, day, hour, minute, second, utc] = match;
  if (allDay) return `${year}-${month}-${day}T00:00:00`;
  if (hour === undefined) return null;
  const civil = `${year}-${month}-${day}T${hour}:${minute}:${second}`;
  const named = /;TZID="?([^";]+)"?/i.exec(parameters)?.[1] ?? (utc ? "UTC" : null);
  if ((named === null) !== (zone === null)) return null;
  return named === zone ? civil : coreCivil(instantToCivil(instantOf(civil, named), zone!));
}

const same = (a: string[], b: string[]) => a.length === b.length && a.every((value, index) => value === b[index]);

/** What changed between two recurrence texts of `doc`. Occurrences with a
 * content of their own are not in the text and stay, except on dates the
 * person excluded. `movedDates` are in the text, as an excluded and an added
 * date, though the core holds each under the date it came from. */
export function recurrencePatch(
  doc: { recurrenceRules?: string[]; excludedRecurrenceRules?: string[]; recurrenceOverrides?: Record<string, PatchObject> },
  before: string | null, after: string | null, frame: Frame, moved: boolean, unmapped: Unmapped[], movedDates: MovedDate[] = [],
): PatchObject {
  const old = parse(before, frame, []);
  const next = parse(after, frame, unmapped);
  const patch: PatchObject = {};
  if (!same(old.rules, next.rules)) patch.recurrenceRules = next.rules.length ? next.rules : null;
  if (!same(old.excludedRules, next.excludedRules)) patch.excludedRecurrenceRules = next.excludedRules.length ? next.excludedRules : null;
  if (after === null) {
    if (doc.recurrenceOverrides) patch.recurrenceOverrides = null;
    return patch;
  }
  const values = dateValues(doc.recurrenceOverrides ?? {}, old, next, movedDates);
  if (!values.size) return patch;
  if (moved) {
    unmapped.push({ field: "recurrence", reason: "The core moves the dates of a series with its time; change dates and time in two edits." });
    return patch;
  }
  if (!doc.recurrenceOverrides) patch.recurrenceOverrides = Object.fromEntries(values);
  else for (const [key, value] of values) patch[pointer("recurrenceOverrides", key)] = value;
  return patch;
}

/** The new value of each date that changed; null takes away what is stored of it. */
function dateValues(stored: Record<string, PatchObject>, old: Parsed, next: Parsed, movedDates: MovedDate[]): Map<string, PatchObject | null> {
  const values = new Map<string, PatchObject | null>();
  // An excluded date stays excluded, whatever else names it (RFC 5545 3.8.5.1).
  const state = ({ excluded, added }: Parsed, key: string) => excluded.has(key) ? "excluded" : added.has(key) ? "added" : "usual";
  const moves = movedDates.map(date => ({
    ...date, away: next.excluded.has(date.key),
    // The day it moved to may itself be excluded; only excluding it now takes the occurrence away.
    kept: next.added.has(date.at) && (old.excluded.has(date.at) || !next.excluded.has(date.at)),
  }));
  const from = new Set(moves.map(({ key }) => key)), to = new Set(moves.filter(({ away, kept }) => away && kept).map(({ at }) => at));
  const own = (key: string) => stored[key]?.excluded !== true && Object.keys(stored[key] ?? {}).length > 0;
  const add = (key: string) => {
    if (own(key)) return; // It is there already.
    if (!to.has(key)) values.set(key, {});
    else if (stored[key]) values.set(key, null);
  };
  for (const key of new Set([...old.excluded, ...old.added, ...next.excluded, ...next.added])) {
    const now = state(next, key);
    if (from.has(key) || state(old, key) === now) continue;
    if (now === "excluded") values.set(key, { excluded: true });
    else if (now === "added") add(key);
    else if (stored[key] && !own(key)) values.set(key, null);
  }
  for (const { key, at, own: rest, away, kept } of moves) {
    if (away && kept) continue;
    // Back on its own date it keeps what else it has; without the new date it is gone.
    if (away) values.set(key, { excluded: true });
    else values.set(key, Object.keys(rest).length ? rest : next.added.has(key) && !old.added.has(key) ? {} : null);
    if (!away && kept && !from.has(at) && !next.excluded.has(at) && !stored[at]) add(at);
  }
  return values;
}
