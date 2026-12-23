import { EventWriteError } from "@musubi/types";

const invalid = () => new EventWriteError("recurrence", "unsupported", "Unsupported or invalid recurrence date.");

/** Validate before ICAL normalization can truncate or normalize an invalid DATE. */
export function recurrenceDateValues(line: string): string[] {
  const match = /^(?:RDATE|EXDATE);VALUE=DATE:([0-9,]+)$/i.exec(line);
  if (!match) throw invalid();
  return match[1].split(",").map(value => {
    if (!/^\d{8}$/.test(value)) throw invalid();
    const iso = `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}`;
    const date = new Date(iso + "T00:00:00Z");
    if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== iso) throw invalid();
    return iso;
  });
}

function zoneOffset(epoch: number, timeZone: string): number {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" })
    .formatToParts(epoch).map(part => [part.type, part.value]));
  return Date.UTC(+parts.year!, +parts.month! - 1, +parts.day!, +parts.hour!, +parts.minute!, +parts.second!) - Math.floor(epoch / 1000) * 1000;
}

/** Whether the platform's time zone data knows this TZID. */
export function knownTimeZone(timeZone: string): boolean {
  try { new Intl.DateTimeFormat("en-US", { timeZone }); return true; } catch { return false; }
}

/** The exact instant of a wall time (given as UTC fields) in an IANA zone.
 * RFC 5545 3.3.5: a time in a gap takes the offset before the transition,
 * a time in a fold its first occurrence. */
export function zonedWallToInstant(wall: number, timeZone: string): Date {
  const before = zoneOffset(wall - 86_400_000, timeZone), after = zoneOffset(wall + 86_400_000, timeZone);
  const valid = [wall - before, wall - after].filter(candidate => candidate + zoneOffset(candidate, timeZone) === wall);
  return new Date(valid.length ? Math.min(...valid) : wall - before);
}
