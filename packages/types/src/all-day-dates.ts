import { recurrenceLines } from "./recurrence-rule";

/** A task's extra dates (RDATE, EXDATE) follow its start or due when an edit
 * switches it between all-day and timed: a calendar never mixes a DATE anchor
 * with DATE-TIME dates. Each date becomes a day, or a time on its day, in the
 * same zone the edit used for the due, because that is the day the person
 * sees. All-day dates are UTC midnights, as Musubi stores all-day days. */

/** The recurrence with every RDATE and EXDATE value turned by `convert`,
 * written as Musubi stores task dates: UTC instants, an all-day day as its
 * UTC midnight. Rules stay as they are. Null when a value cannot be turned:
 * `convert` gave no answer, or a line is not plain dates (a PERIOD or a zone
 * Musubi keeps as it read it). */
export function retypeRecurrenceDates(recurrence: string, convert: (value: Date) => Date | null): string | null {
  const lines: string[] = [];
  for (const line of recurrenceLines(recurrence)) {
    const match = /^(RDATE|EXDATE)(;VALUE=DATE)?:([0-9TZ,]+)$/i.exec(line);
    if (!match) {
      if (/^(RDATE|EXDATE)[;:]/i.test(line)) return null;
      lines.push(line);
      continue;
    }
    const values: string[] = [];
    for (const value of match[3]!.split(",")) {
      const read = readDateValue(value), turned = read && convert(read);
      if (!turned) return null;
      values.push(turned.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z"));
    }
    lines.push(`${match[1]!.toUpperCase()}:${values.join(",")}`);
  }
  return lines.join("\n");
}

/** Whether the recurrence holds extra dates (RDATE, EXDATE). */
export function hasRecurrenceDates(recurrence: string | null | undefined): boolean {
  return !!recurrence && recurrenceLines(recurrence).some(line => /^(?:RDATE|EXDATE)[;:]/i.test(line));
}

function readDateValue(value: string): Date | null {
  const match = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})Z)?$/.exec(value);
  if (!match) return null;
  const date = new Date(Date.UTC(+match[1]!, +match[2]! - 1, +match[3]!, +(match[4] ?? 0), +(match[5] ?? 0), +(match[6] ?? 0)));
  return Number.isNaN(date.getTime()) ? null : date;
}

type Wall = { day: string; time: number };
const formatters = new Map<string, Intl.DateTimeFormat>();
/** The wall day (YYYY-MM-DD) and the milliseconds into it of an instant in a zone. */
function wallIn(instant: Date, zone: string): Wall {
  let format = formatters.get(zone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
    formatters.set(zone, format);
  }
  const part = Object.fromEntries(format.formatToParts(instant).map(item => [item.type, item.value]));
  return { day: `${part.year}-${part.month}-${part.day}`, time: ((+part.hour! * 60 + +part.minute!) * 60 + +part.second!) * 1000 + instant.getUTCMilliseconds() };
}
/** The instant of a wall day and time in a zone; a time the zone skips or
 * repeats has no single instant, so null. */
function instantIn(day: string, time: number, zone: string): Date | null {
  const wall = Date.parse(`${day}T00:00:00Z`) + time;
  const offset = (instant: number) => { const seen = wallIn(new Date(instant), zone); return Date.parse(`${seen.day}T00:00:00Z`) + seen.time - instant; };
  // The offsets a day either side cover any one change at this wall time.
  const found = new Set([offset(wall - 86_400_000), offset(wall + 86_400_000)].map(at => wall - at).filter(instant => offset(instant) === wall - instant));
  return found.size === 1 ? new Date([...found][0]!) : null;
}

let zones: string[] | undefined;
function allZones() {
  // The API's ES2020 lib does not declare Intl.supportedValuesOf; Node 22 has it.
  zones ??= ["UTC", ...(Intl as unknown as { supportedValuesOf(key: "timeZone"): string[] }).supportedValuesOf("timeZone")];
  return zones;
}

/** The turn of dates for an edit whose zone is not known (an older client that
 * switched the due but left the dates): the zones in which the old due and
 * the new due are the same day (or the same day at the new time) are the
 * ones the edit can have used, and a date is turned only when every one of
 * them gives the same answer. Each zone is applied with its own offset at
 * each date, so a daylight saving change between them counts. */
export function anyZoneDateTurn(before: Date, beforeAllDay: boolean, after: Date, afterAllDay: boolean): (value: Date) => Date | null {
  if (beforeAllDay === afterAllDay) return () => null;
  const timedDue = afterAllDay ? before : after, day = (afterAllDay ? after : before).toISOString().slice(0, 10);
  const possible = allZones().filter(zone => wallIn(timedDue, zone).day === day);
  return value => {
    const answers = new Set<number>();
    for (const zone of possible) {
      if (afterAllDay) answers.add(Date.parse(`${wallIn(value, zone).day}T00:00:00Z`));
      else {
        const instant = instantIn(value.toISOString().slice(0, 10), wallIn(after, zone).time, zone);
        if (!instant) return null;
        answers.add(instant.getTime());
      }
      if (answers.size > 1) return null;
    }
    return answers.size === 1 ? new Date([...answers][0]!) : null;
  };
}

/** The turn the web client makes in the person's own zone: a time becomes its
 * local day, a day becomes local midnight, as `withTaskAllDay` does for the due. */
export function zoneDateTurn(zone: string, allDay: boolean): (value: Date) => Date | null {
  return allDay ? value => new Date(`${wallIn(value, zone).day}T00:00:00Z`) : value => instantIn(value.toISOString().slice(0, 10), 0, zone);
}

/** Whether a client edit switched the task between all-day and timed but kept
 * extra dates that its zone could not turn. The server stores what a current
 * client sends, so the client refuses such an edit itself. Dates that come
 * back as they were are fine when the turn leaves them as they were. */
export const TASK_DATES_UNTURNED_MESSAGE = "Musubi could not move this task's extra dates in your time zone. Switch it back to save your other changes.";
export function taskDatesLeftUnturned(before: { isAllDay: boolean; recurrence?: string | null }, after: { isAllDay: boolean; recurrence?: string | null }, zone: string): boolean {
  if (before.isAllDay === after.isAllDay || !hasRecurrenceDates(before.recurrence) || (after.recurrence ?? null) !== (before.recurrence ?? null)) return false;
  return retypeRecurrenceDates(before.recurrence!, zoneDateTurn(zone, after.isAllDay)) !== before.recurrence;
}
