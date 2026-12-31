import { dayAt, dayStart, eventDays } from "@musubi/calendar/view";
import { people, type PeopleTexts } from "@musubi/i18n/areas/people";
import { formatFor, textFor, type Language, type Text } from "@musubi/i18n";
import type { PartialDate } from "./contact";
import type { CardField, Meeting } from "./model";
import { meetingSpan } from "./meetings";
import type { ReachKind } from "./reach";

/** How the viewer reads dates and times. */
export type Reading = { language: Language; timeZone: string; hour12: boolean };

/** The sentences both platforms build the same way. */
export function wordsFor({ language, timeZone, hour12 }: Reading) {
  const t: Text<PeopleTexts> = textFor(language, people), format = formatFor(language);
  const time = (instant: number) => format.date(instant, { hour: "numeric", minute: "2-digit", hour12, timeZone });

  function day(instant: number, now: number) {
    const distance = dayAt(instant, timeZone) - dayAt(now, timeZone);
    if (distance === 0) return { name: t("when.today"), near: true };
    if (distance === 1) return { name: t("when.tomorrow"), near: true };
    if (distance === -1) return { name: t("when.yesterday"), near: true };
    const sameYear = Math.abs(distance) < 300;
    return {
      name: format.date(instant, {
        ...(distance > 0 && sameYear && { weekday: "long" }),
        day: "numeric",
        month: "long",
        ...(!sameYear && { year: "numeric" }),
        timeZone,
      }),
      near: false,
    };
  }

  function length(minutes: number) {
    const hours = Math.floor(minutes / 60), rest = minutes % 60;
    if (hours === 0) return t("when.minutes", { minutes: rest });
    return rest === 0 ? t("when.hours", { hours }) : t("when.hoursMinutes", { hours, minutes: rest });
  }

  /** "today 12:30", "Thursday, January 14, 10:00", and for a past one only its day. */
  function when(meeting: Meeting, now: number) {
    const span = meetingSpan(meeting, timeZone);
    const start = day(meeting.isAllDay ? dayStart(eventDays(meeting, timeZone).startDay, timeZone) : span.start, now);
    if (meeting.isAllDay || span.end <= now) return start.name;
    return start.near
      ? t("when.at", { day: start.name, time: time(span.start) })
      : t("when.on", { day: start.name, time: time(span.start) });
  }

  const kind = (value: ReachKind) => (typeof value === "object" ? value.text : t(`kind.${value}`));

  return {
    t,
    format,
    time,
    day: (instant: number, now: number) => day(instant, now).name,
    /** The day standing alone, as the name of a row. */
    dayTitle(instant: number, now: number) {
      const { name } = day(instant, now);
      return name.charAt(0).toLocaleUpperCase(language) + name.slice(1);
    },
    length,
    span: (start: number, end: number) => t("when.span", { start: time(start), end: time(end) }),
    when,
    /** On the card: also how long until then, for what is left of today. */
    whenLeft(meeting: Meeting, now: number) {
      const span = meetingSpan(meeting, timeZone), said = when(meeting, now);
      if (meeting.isAllDay || span.end <= now) return said;
      if (span.start <= now) return t("when.now", { time: time(span.end) });
      if (dayAt(span.start, timeZone) !== dayAt(now, timeZone)) return said;
      return t("when.soon", { when: said, left: length(Math.ceil((span.start - now) / 60_000)) });
    },
    title: (meeting: Meeting) => meeting.title.trim() || t("when.untitled"),
    kind,
    /** Beside a number on the card. "other" says nothing there. */
    kindOnCard: (value: ReachKind) => (value === "other" ? undefined : kind(value)),
    fields: (fields: readonly CardField[]) => format.list(fields.map(field => t(`refused.field.${field}`))),
    birthday({ year, month, day: date }: PartialDate) {
      if (!month || !date) return "";
      // A leap year, so that 29 February is a day also without a year.
      const at = new Date(Date.UTC(2000, month - 1, date));
      if (year) at.setUTCFullYear(year);
      return format.date(at, { day: "numeric", month: "long", ...(year && { year: "numeric" }), timeZone: "UTC" });
    },
    monthName: (month: number) => format.date(Date.UTC(2000, month - 1, 1), { month: "long", timeZone: "UTC" }),
  };
}

export type Words = ReturnType<typeof wordsFor>;
