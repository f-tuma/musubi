import { isRecurrenceRuleLine, recurrenceLines, recurrenceRuleValue, type OccurrenceStart } from "@musubi/types";
import type { ICalendarEventBase } from "./interfaces";
import { EventExpansionError, expandRecurringEvents } from "./recurrence";
import { civilToInstant, instantToCivil } from "./time-zone";

/** The end of a rule follows the dates of its series when the series moves.
 *
 * Where the remaining occurrences stay on their dates (Mondays that start a
 * week later) the last date stays: the series gets shorter, and no occurrence
 * is added after its end. Where they go to other dates, the end goes with
 * them and none is lost. A COUNT is the person's number either way. An UNTIL
 * keeps the form of the series: a date when all-day, UTC when zoned, a wall
 * time when floating.
 *
 * No series is expanded to its end, which may be thousands of years away: how
 * it moves shows in its first occurrences. musubi-sync (musubi-engine
 * series/until.rs) applies the same rule. */
export function withMovedUntil<T extends ICalendarEventBase>(before: ICalendarEventBase, after: T): T {
  if (!before.recurrence || after.recurrence !== before.recurrence || !timesChanged(before, after)) return after;
  const lines = recurrenceLines(before.recurrence);
  const index = lines.findIndex(isRecurrenceRuleLine);
  if (index === -1) return after;
  const prefix = /^RRULE:/i.test(lines[index]!) ? "RRULE:" : "";
  const rule = recurrenceRuleValue(lines[index]!)!;
  const end = untilOf(rule);
  if (end === undefined) return after;
  const from = Repeats.of(before, lines, index), to = Repeats.of(after, lines, index);
  const moved = movedEnd(rule, end, from, to);
  if (moved === undefined) throw new Error("The end of this series cannot follow the move. No changes were saved.");
  if (moved === end) return after;
  lines[index] = prefix + rule.split(";").map(part => untilOf(part) === undefined ? part : `UNTIL=${moved}`).join(";");
  return { ...after, recurrence: lines.join("\n") };
}

const DAY = 86_400_000, HOUR = 3_600_000;
/** The last civil second any calendar reaches. */
const LAST = Date.parse("9999-12-31T23:59:59Z");
/** So many occurrences tell how a series repeats. */
const SAMPLE = 24;
/** The most occurrences counted to find the end of a series that moves unevenly. */
const COUNTED = 1000;

function timesChanged(before: ICalendarEventBase, after: ICalendarEventBase): boolean {
  const a = before.timeModel, b = after.timeModel;
  if (!a || !b || a.kind === "legacy-unknown" || b.kind === "legacy-unknown") return false;
  return a.kind !== b.kind || before.start.getTime() !== after.start.getTime() ||
    ("startLocal" in a && "startLocal" in b && a.startLocal !== b.startLocal) ||
    (a.kind === "zoned" && b.kind === "zoned" && a.timeZone !== b.timeZone);
}

function untilOf(rule: string): string | undefined {
  return rule.split(";").map(part => part.split("=")).find(([name]) => name!.toUpperCase() === "UNTIL")?.[1]?.toUpperCase();
}
const isDate = (end: string) => /^\d{8}$/.test(end);
const day = (civil: number) => Math.floor(civil / DAY) * DAY;
const timeOfDay = (civil: number) => civil - day(civil);
const iso = (civil: number) => new Date(civil).toISOString().slice(0, 19);
const several = (rule: string) => /HOURLY|MINUTELY|SECONDLY|BYHOUR|BYMINUTE|BYSECOND/i.test(rule);
const endless = (rule: string) => rule.split(";").filter(part => untilOf(part) === undefined && !/^COUNT=/i.test(part)).join(";");

/** The wall time an UNTIL value shows, a date at its end; undefined for none. */
function written(end: string): number | undefined {
  const match = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})Z?)?$/.exec(end);
  if (!match) return undefined;
  const [, y, mo, d, h = "23", mi = "59", s = "59"] = match;
  const value = Date.parse(`${y}-${mo}-${d}T${h}:${mi}:${s}Z`);
  return Number.isNaN(value) ? undefined : value;
}

/** What the occurrences of one side of the move are counted from. Times are
 * civil milliseconds: wall times in the series' zone on a UTC axis. */
class Repeats {
  private constructor(readonly event: ICalendarEventBase, readonly start: number, readonly zone: string | undefined, readonly allDay: boolean,
    private readonly lines: string[], private readonly index: number) {}

  static of(event: ICalendarEventBase, lines: string[], index: number): Repeats {
    const model = event.timeModel;
    if (!model || model.kind === "legacy-unknown") throw new Error("Moving the end of a series requires an explicit time model.");
    const start = model.kind === "all-day" ? day(event.start.getTime()) : Date.parse(model.startLocal.slice(0, 19) + "Z");
    return new Repeats(event, start, model.kind === "zoned" ? model.timeZone : undefined, model.kind === "all-day", lines, index);
  }

  /** The wall times of the occurrences of `rule` up to `until`, or of its
   * first `count` occurrences. */
  occurrences(rule: string, until: number): number[] {
    const lines = [...this.lines]; lines[this.index] = "RRULE:" + rule;
    const event = { ...this.event, recurrence: lines.join("\n") };
    const counted = /(?:^|;)COUNT=/i.test(rule);
    const rangeEnd = counted ? new Date(LAST) : new Date(Math.min(until, LAST) + 2 * DAY);
    return expandRecurringEvents([event], new Date(this.start - 2 * DAY), rangeEnd, { consumerTimeZone: "UTC" })
      .flatMap(occurrence => occurrence.occurrenceIdentity ? [this.civil(occurrence.occurrenceIdentity.originalStart)] : [])
      .filter(at => counted || at <= until);
  }

  private civil(original: OccurrenceStart): number {
    if (original.kind === "date") return Date.parse(`${original.value}T00:00:00Z`);
    if (original.kind === "floating") return Date.parse(original.value.slice(0, 19) + "Z");
    return Date.parse(instantToCivil(new Date(original.value), this.zone ?? "UTC").slice(0, 19) + "Z");
  }

  /** The last wall time the UNTIL value `end` lets in. */
  moment(end: string): number | undefined {
    const at = written(end);
    if (at === undefined || !end.endsWith("Z") || !this.zone) return at;
    // Read a day earlier, so an instant past the zone's last wall time (year
    // 9999) is not converted; no calendar reaches such an end.
    const civil = Date.parse(instantToCivil(new Date(at - DAY), this.zone).slice(0, 19) + "Z") + DAY;
    return civil <= LAST ? civil : undefined;
  }

  /** The last date `end` lets an occurrence at the series' time of day be on. */
  lastDay(end: string): number | undefined {
    const until = this.moment(end);
    if (until === undefined) return undefined;
    return day(until) + timeOfDay(this.start) <= until ? day(until) : day(until) - DAY;
  }

  /** The UNTIL value of the wall time `at`, in the form of this series. */
  end(at: number): string | undefined {
    if (!(at <= LAST)) return undefined;
    if (this.allDay || !this.zone) return this.text(at);
    const instant = civilToInstant(iso(at), this.zone, "explicit");
    return instant && instant.getTime() <= LAST ? stamp(instant.getTime(), "Z") : undefined;
  }

  text(at: number): string {
    return this.allDay ? stamp(at, "").slice(0, 8) : stamp(at, this.zone ? "Z" : "");
  }
}
const stamp = (at: number, suffix: string) => iso(at).replace(/[-:]/g, "") + suffix;

/** The move of the first occurrence: the whole distance and the change of the
 * time of day alone. Two hours over midnight is a move of the time, not of the day. */
function seriesMove(from: Repeats, to: Repeats) {
  const by = to.start - from.start;
  const time = Math.abs(by) >= 12 * HOUR && day(from.start) !== day(to.start) ? timeOfDay(to.start) - timeOfDay(from.start) : by;
  const on = (at: number, shift: number) => to.allDay ? day(at + shift) : at + shift;
  return { key: (at: number) => on(at, by), sameDay: (at: number) => on(at, time) };
}
type Move = ReturnType<typeof seriesMove>;
type Goes = "stay" | "time" | "along" | "unevenly";

function movedEnd(rule: string, end: string, from: Repeats, to: Repeats): string | undefined {
  const at = written(end);
  if (at === undefined) return undefined;
  const kept = from.allDay === to.allDay && !!from.zone === !!to.zone ? end : undefined;
  const move = seriesMove(from, to);
  const goes = howItGoes(rule, from, to, move);
  if (goes === undefined) return undefined;
  const ends = several(rule) ? momentAfter(rule, end, from, to, move, goes, kept) : dayAfter(rule, end, from, to, move, goes, kept);
  return ends ?? kept ?? to.text(at);
}

/** How the occurrences of `rule` go when the series moves; undefined when it does not expand. */
function howItGoes(rule: string, from: Repeats, to: Repeats, move: Move): Goes | undefined {
  const sampled = samples(endless(rule), from, to);
  if (!sampled) return undefined;
  const [was, now] = sampled;
  const place = (t: number) => several(rule) ? t : day(t);
  // The first occurrence is the start, whatever the rule says.
  const after = (start: number, on: number[]) => new Set(on.map(place).filter(t => t > place(start)));
  const later = Math.max(from.start, to.start);
  const there = after(later, now);
  const byTime = after(later, was.map(move.sameDay));
  const alike = [...byTime].filter(t => there.has(t)).length * 2 > there.size;
  if (together(after(later, was), there)) return alike && !several(rule) ? "time" : "stay";
  if (together(after(to.start, was.map(move.key)), after(to.start, now))) return "along";
  return "unevenly";
}

/** `a` and `b` are the same up to where the shorter one is cut off. */
function together(a: Set<number>, b: Set<number>): boolean {
  if (!a.size || !b.size) return !a.size && !b.size;
  const last = Math.min(Math.max(...a), Math.max(...b));
  const upTo = (s: Set<number>) => [...s].filter(t => t <= last).sort((x, y) => x - y).join();
  return upTo(a) === upTo(b);
}

/** The first occurrences of `rule`, which has no end, on both sides: enough of
 * them after the later start, or all of a hundred years. */
function samples(rule: string, from: Repeats, to: Repeats): [number[], number[]] | undefined {
  const later = Math.max(from.start, to.start);
  let out: [number[], number[]] | undefined;
  for (const span of [1, 30, 400, 3_653, 36_525]) {
    const until = Math.min(later + span * DAY, LAST);
    try {
      out = [from.occurrences(rule, until), to.occurrences(rule, until)];
    } catch (error) {
      // Rare occurrences of a rule by the minute: those found will do.
      if (out && error instanceof EventExpansionError && error.reason === "recurrence-budget-exceeded") break;
      return undefined;
    }
    if (Math.min(...out.map(on => on.filter(t => t > later).length)) >= SAMPLE || until === LAST) break;
  }
  return out;
}

/** The end of a rule with one occurrence a day at most: the date of the last
 * one it lets in decides. */
function dayAfter(rule: string, end: string, from: Repeats, to: Repeats, move: Move, goes: Goes, kept: string | undefined): string | undefined {
  const last = from.lastDay(end);
  if (last === undefined) return undefined;
  const at = last + timeOfDay(from.start);
  const target = goes === "stay" ? last : goes === "time" ? day(move.sameDay(at)) : goes === "along" ? day(move.key(at)) : counted(rule, end, from, to);
  if (target === undefined || !(target <= LAST)) return undefined;
  const lastDay = day(target);
  const moment = isDate(end) ? undefined : from.moment(end);
  const candidates = [kept, moment === undefined ? undefined : to.end(goes === "along" ? move.key(moment) : move.sameDay(moment)),
    to.end(lastDay + timeOfDay(to.start))];
  return candidates.find(candidate => candidate !== undefined && to.lastDay(candidate) === lastDay);
}

/** The end of a rule with several occurrences a day. */
function momentAfter(rule: string, end: string, from: Repeats, to: Repeats, move: Move, goes: Goes, kept: string | undefined): string | undefined {
  const at = from.moment(end);
  if (at === undefined) return undefined;
  const there = goes === "stay" || goes === "time" ? at : goes === "along" ? move.key(at) : counted(rule, end, from, to);
  if (there === undefined) return undefined;
  if (kept !== undefined && to.moment(kept) === there) return kept;
  return to.end(there);
}

/** The wall time of the occurrence `rule` ends with on the new side to have as
 * many as before; undefined for more than COUNTED. */
function counted(rule: string, end: string, from: Repeats, to: Repeats): number | undefined {
  const until = from.moment(end);
  if (until === undefined) return undefined;
  const first = (side: Repeats, n: number) => side.occurrences(`${endless(rule)};COUNT=${n}`, LAST);
  const count = first(from, COUNTED + 1).filter(t => t <= until).length;
  if (count > COUNTED) return undefined;
  // The start is an occurrence also of a rule that ends before it.
  const all = first(to, Math.max(count, 1));
  return all[all.length - 1];
}
