import ICAL from "ical.js";
import { EventWriteError, recurrenceLines, recurrenceRuleValue } from "@musubi/types";
import { knownTimeZone, recurrenceDateValues, zonedWallToInstant } from "./recurrence_dates";
function utcMidnight(t: {year:number;month:number;day:number}) { return new Date(Date.UTC(t.year,t.month-1,t.day)); }
export function allDayTime(d: Date) {
  return ICAL.Time.fromData({
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    isDate: true,
  });
}

function recurrenceDate(time: ICAL.Time) {
  const date = time.isDate ? utcMidnight(time) : time.toJSDate();
  return date
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");
}

export function recurrenceFrom(component: ICAL.Component): string | null {
  const property = component.getFirstProperty("rrule"), rrule = property?.getFirstValue() as ICAL.Recur | undefined;
  const task = component.name === "vtodo";
  if (!rrule) {
    if (!task && ["rdate", "exdate"].some(name => component.hasProperty(name))) throw new EventWriteError("recurrence", "unsupported", "Dated recurrence requires a representable recurrence rule.");
    // A task's dates without a rule are its whole repetition (RFC 5545
    // 3.8.5.2); exclusions alone exclude nothing.
    if (!task || !component.hasProperty("rdate")) return null;
  }
  // ical.js reads `RRULE: FREQ=DAILY` without its FREQ; the trimmed text keeps it.
  const lines = new Set<string>(rrule ? [`RRULE:${rrule.freq ? rrule.toString() : recurrenceRuleValue(property!.toICALString()) ?? rrule.toString()}`] : []);
  for (const propertyName of ["exdate", "rdate"] as const) {
    for (const property of component.getAllProperties(propertyName)) {
      // A task line Musubi cannot read as dates (a PERIOD, a malformed value)
      // is kept as stored: the task still imports, and the writer refuses to
      // change that line, which is never rewritten.
      if (task) {
        const read = taskRecurrenceDates(property, propertyName);
        if (read) for (const line of read) lines.add(line);
        else lines.add(property.toICALString());
        continue;
      }
      for (const time of property.getValues() as ICAL.Time[]) {
        if (time.isDate) {
          if (!(component.getFirstPropertyValue("dtstart") as ICAL.Time)?.isDate) throw new EventWriteError("recurrence", "unsupported", "DATE recurrence requires an all-day event.");
          const line = `${propertyName.toUpperCase()};VALUE=DATE:${time.toICALString()}`;
          recurrenceDateValues(line);
          lines.add(line);
        } else lines.add(`${propertyName.toUpperCase()}:${recurrenceDate(time)}`);
      }
    }
  }

  return [...lines].join("\n");
}

/** The zone a TZID names in the resource itself: its one VTIMEZONE with that
 * TZID, or undefined when the resource defines none (or several). */
function definedZone(property: ICAL.Property, tzid: string): ICAL.Timezone | undefined {
  let calendar = property.parent;
  while (calendar?.parent) calendar = calendar.parent;
  const definitions = calendar?.getAllSubcomponents("vtimezone").filter(item => item.getFirstPropertyValue("tzid") === tzid) ?? [];
  return definitions.length === 1 && definitions[0]!.getAllSubcomponents().some(item => item.name === "standard" || item.name === "daylight")
    ? new ICAL.Timezone({ component: definitions[0]!, tzid }) : undefined;
}

/** A task's EXDATE or RDATE values as UTC lines, or null when one of them is
 * not a date or time this reader understands. A TZID value takes the
 * resource's own VTIMEZONE definition (RFC 5545 3.2.19), else the platform's
 * zone data, as the writer does (`recurrenceDateTime`); a floating one is
 * read as UTC: the server's own zone never decides a date. */
export function taskRecurrenceDates(property: ICAL.Property, name: "exdate" | "rdate"): string[] | null {
  try {
    const values = property.getValues(), tzid = property.getParameter("tzid");
    if (!values.every(value => value instanceof ICAL.Time)) return null;
    if (tzid !== undefined && typeof tzid !== "string") return null;
    const defined = tzid === undefined ? undefined : definedZone(property, tzid);
    if (tzid !== undefined && !defined && !knownTimeZone(tzid)) return null;
    return (values as ICAL.Time[]).map(time => {
      if (time.isDate || time.zone === ICAL.Timezone.utcTimezone) return `${name.toUpperCase()}:${recurrenceDate(time)}`;
      const wall = Date.UTC(time.year, time.month - 1, time.day, time.hour, time.minute, time.second);
      let instant: Date;
      if (defined) {
        const zoned = ICAL.Time.fromData({ year: time.year, month: time.month, day: time.day, hour: time.hour, minute: time.minute, second: time.second }, defined);
        instant = new Date(zoned.toUnixTime() * 1000);
      } else instant = tzid === undefined ? new Date(wall) : zonedWallToInstant(wall, tzid);
      return `${name.toUpperCase()}:${recurrenceDate(ICAL.Time.fromJSDate(instant, true))}`;
    });
  } catch { return null; }
}
const INVALID_DATE = "Unsupported or invalid recurrence date.";
const refuse = (detail: string): never => { throw new EventWriteError("recurrence", "unsupported", detail); };

/** One EXDATE or RDATE value as the time this component writes: a DATE on an
 * all-day component, else the exact UTC instant (a TZID value is converted
 * with the platform's zone data, so other readers see the same moment). */
function recurrenceDateTime(value: string, type: string | undefined, tzid: string | undefined, isAllDay: boolean): ICAL.Time {
  if (/^\d{8}$/.test(value)) {
    if (type === "DATE-TIME" || tzid !== undefined) refuse(INVALID_DATE);
    if (!isAllDay) refuse("DATE recurrence requires an all-day event.");
    const [iso] = recurrenceDateValues(`EXDATE;VALUE=DATE:${value}`);
    return allDayTime(new Date(`${iso}T00:00:00Z`));
  }
  const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/.exec(value);
  if (!match || type === "DATE" || (match[7] && tzid !== undefined)) return refuse(INVALID_DATE);
  const wall = new Date(Date.UTC(+match[1]!, +match[2]! - 1, +match[3]!, +match[4]!, +match[5]!, +match[6]!));
  if (wall.getUTCFullYear() !== +match[1]! || wall.getUTCMonth() + 1 !== +match[2]! || wall.getUTCDate() !== +match[3]! || wall.getUTCHours() !== +match[4]! || wall.getUTCMinutes() !== +match[5]! || wall.getUTCSeconds() !== +match[6]!) refuse(INVALID_DATE);
  // A floating value is read as UTC, as Musubi stores it.
  if (isAllDay) return allDayTime(wall);
  return ICAL.Time.fromJSDate(tzid === undefined ? wall : zonedWallToInstant(wall.getTime(), tzid), true);
}

/** Writes an EXDATE or RDATE line; a value it cannot write is refused, or
 * handed to `unwritable` so the other values are still written. */
function addRecurrenceDates(component: ICAL.Component, line: string, isAllDay: boolean, unwritable?: (values: string[]) => void) {
  const match = /^(EXDATE|RDATE)((?:;[A-Za-z0-9-]+=[^;:",]*)*):(.*)$/i.exec(line);
  if (!match) return refuse(INVALID_DATE);
  const name = match[1]!.toUpperCase(), parameters = new Map<string, string>();
  for (const parameter of match[2]!.split(";").slice(1)) {
    const [key, value] = parameter.split("=") as [string, string];
    if (parameters.has(key.toUpperCase()) || !["VALUE", "TZID"].includes(key.toUpperCase())) refuse(INVALID_DATE);
    parameters.set(key.toUpperCase(), value);
  }
  const type = parameters.get("VALUE")?.toUpperCase(), tzid = parameters.get("TZID");
  if ((type !== undefined && type !== "DATE" && type !== "DATE-TIME") || (tzid !== undefined && !knownTimeZone(tzid))) refuse(INVALID_DATE);
  const written: Array<[string, ICAL.Time]> = [], rejected: string[] = [];
  for (const value of match[3]!.split(",")) {
    try { written.push([value, recurrenceDateTime(value, type, tzid, isAllDay)]); }
    catch (error) { if (!unwritable || !(error instanceof EventWriteError)) throw error; rejected.push(value); }
  }
  // An explicit DATE list stays one property, as stored.
  if (type === "DATE" && written.length) component.addProperty(ICAL.Property.fromString(`${name};VALUE=DATE:${written.map(([value]) => value).join(",")}`));
  else for (const [, time] of written) component.addPropertyWithValue(name.toLowerCase(), time);
  if (rejected.length) unwritable!([`${name}${match[2]}:${rejected.join(",")}`]);
}

/** Writes every stored recurrence line to the component. Provider writes
 * refuse a line no writer can express, with its reason. An export
 * (`keep-as-text`) writes X- lines as stored and keeps any other such line as
 * X-MUSUBI-RECURRENCE text: one line never fails the rest. */
export function addRecurrence(
  component: ICAL.Component,
  recurrence: string | null | undefined,
  isAllDay: boolean,
  unwritable: "refuse" | "keep-as-text" = "refuse",
) {
  if (!recurrence) return;
  const exporting = unwritable === "keep-as-text";
  const keep = (lines: string[]) => { for (const line of lines) component.addPropertyWithValue("x-musubi-recurrence", line); };
  const asStored = (line: string) => {
    let property: ICAL.Property;
    try { property = ICAL.Property.fromString(line); } catch { return refuse("Unsupported recurrence line. No changes were saved."); }
    component.addProperty(property);
  };
  const write = (line: string) => {
    const rule = recurrenceRuleValue(line);
    if (rule !== null) {
      // ical.js drops RSCALE and SKIP (RFC 7529); such a rule goes out as text.
      if (/(^|;)(RSCALE|SKIP)=/i.test(rule)) return asStored(`RRULE:${rule}`);
      let recur: ICAL.Recur;
      try { recur = ICAL.Recur.fromString(rule.toUpperCase()); } catch { return refuse("Unsupported recurrence rule. No changes were saved."); }
      component.addPropertyWithValue("rrule", recur);
    } else if (/^DTSTART[;:]/i.test(line)) {
      // The component's DTSTART is written from the event; the time model
      // accepts an embedded DTSTART only when it is that same start.
    } else if (/^(EXDATE|RDATE)[;:]/i.test(line)) {
      addRecurrenceDates(component, line, isAllDay, exporting ? keep : undefined);
    } else if (/^RRULE[;:]/i.test(line) || (exporting && /^(EXRULE|X-[A-Z0-9-]+)[;:]/i.test(line))) {
      // A rule with parameters goes out exactly as stored. EXRULE does too in
      // an export. A provider is never sent one: Musubi does not read a native
      // EXRULE, so an edit keeps that one, and writing another beside it could
      // not later be told apart from it.
      asStored(line);
    } else if (/^EXRULE[;:]/i.test(line)) {
      refuse("An exclusion rule (EXRULE) cannot be written to a calendar from Musubi. No changes were saved.");
    } else {
      refuse("Unsupported recurrence line. No changes were saved.");
    }
  };
  for (const line of recurrenceLines(recurrence)) {
    try { write(line); }
    catch (error) {
      if (!exporting || !(error instanceof EventWriteError)) throw error;
      keep([line]);
    }
  }
}
