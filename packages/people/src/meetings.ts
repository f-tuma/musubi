import { busySpans, dayAt, dayStart, eventBlock, eventDays, freeTime, takesTime, type DayNumber, type Span } from "@musubi/calendar/view";
import { civilToInstant } from "@musubi/calendar";
import type { ContactCard } from "./contact";
import type { Meeting, PeopleState, PlanCalendar } from "./model";
import { nameParts } from "./names";
import { emailKey, mainEmail } from "./reach";
import { plainText } from "./sort";

const HOUR = 3_600_000;

/** When a meeting is for a person in `timeZone`. An all-day one takes its whole days. */
export function meetingSpan(meeting: Meeting, timeZone: string): Span {
  if (!meeting.isAllDay) return { start: meeting.start.getTime(), end: meeting.end.getTime() };
  const { startDay, endDay } = eventDays(meeting, timeZone);
  return { start: dayStart(startDay, timeZone), end: dayStart(endDay, timeZone) };
}

/** The meetings the viewer goes to, by the address of each guest. */
export type MeetingsByEmail = Map<string, Meeting[]>;

export function meetingsByEmail(meetings: readonly Meeting[]): MeetingsByEmail {
  const byEmail: MeetingsByEmail = new Map();
  for (const meeting of meetings) {
    if (meeting.isCanceled || meeting.answer === "declined") continue;
    for (const guest of meeting.guests) {
      if (guest.answer === "declined") continue;
      const key = emailKey(guest.email), known = byEmail.get(key);
      if (known) known.push(meeting);
      else byEmail.set(key, [meeting]);
    }
  }
  return byEmail;
}

/**
 * What the viewer and a person have together, found by the person's addresses.
 * Without an address nothing is claimed. `next` starts with the nearest one,
 * `past` with the latest.
 */
export function meetingsWith(card: ContactCard, byEmail: MeetingsByEmail, now: number, timeZone: string): { next: Meeting[]; past: Meeting[] } {
  const all = [...new Set((card.emails ?? []).flatMap(email => byEmail.get(emailKey(email.address)) ?? []))]
    .map(meeting => ({ meeting, span: meetingSpan(meeting, timeZone) }))
    .sort((a, b) => a.span.start - b.span.start);
  return {
    next: all.filter(({ span }) => span.end > now).map(({ meeting }) => meeting),
    past: all.filter(({ span }) => span.end <= now).map(({ meeting }) => meeting).reverse(),
  };
}

/** Whether the person said they come. Whoever calls the meeting comes too. */
export function isComing(card: ContactCard, meeting: Meeting): boolean {
  const own = new Set((card.emails ?? []).map(email => emailKey(email.address)));
  return meeting.guests.some(guest => own.has(emailKey(guest.email)) && (guest.answer === "accepted" || guest.isOrganizer === true));
}

const SOON_DAYS = 7;
const SOON_PEOPLE = 5;

/** The people the viewer meets within a week, nearest first, each with that meeting. */
export function seeingSoon<Item extends { card: ContactCard }>(
  items: readonly Item[],
  byEmail: MeetingsByEmail,
  now: number,
  timeZone: string,
  limit = SOON_PEOPLE,
): { item: Item; meeting: Meeting }[] {
  const until = dayStart(dayAt(now, timeZone) + SOON_DAYS, timeZone);
  return items
    .flatMap(item => {
      const meeting = meetingsWith(item.card, byEmail, now, timeZone).next.find(next => isComing(item.card, next));
      return meeting && meetingSpan(meeting, timeZone).start < until ? [{ item, meeting }] : [];
    })
    .sort((a, b) => meetingSpan(a.meeting, timeZone).start - meetingSpan(b.meeting, timeZone).start)
    .slice(0, limit);
}

/** A free slot of a day. `mention` is an event of that day with the person's name in it: shown, never a reason to leave the day out. */
export type PlanSlot = Span & { day: DayNumber; mention: Meeting | null };

const PLAN_DAYS = 14;
const PLAN_HOURS = { from: 8, to: 20 };
const HALF_HOUR = HOUR / 2;

function mentions(title: string, card: ContactCard): boolean {
  const words = plainText(title).split(/[^\p{L}\p{N}]+/u);
  const { given, surname } = nameParts(card.name);
  const named = plainText(given).split(/\s+/).filter(word => word.length > 1);
  return named.length > 0 ? named.some(word => words.includes(word)) : surname.length > 1 && words.includes(plainText(surname));
}

const clock = (day: DayNumber, hour: number, timeZone: string) =>
  civilToInstant(`${new Date(day * 24 * HOUR).toISOString().slice(0, 10)}T${String(hour).padStart(2, "0")}:00:00`, timeZone, "explicit")!.getTime();

/**
 * The first free slot of each of the next two weeks' days, from tomorrow. Only
 * two things take a slot away: the viewer's own time, and a meeting the data
 * says the person goes to. Days that are not loaded are left out.
 */
export function planSlots(
  state: Pick<PeopleState, "calendars" | "meetings" | "meetingsKnown">,
  card: ContactCard,
  minutes: number,
  now: number,
  timeZone: string,
): PlanSlot[] {
  const length = minutes * 60_000;
  if (!(length > 0)) return [];
  const mine = new Set(state.calendars.filter(calendar => calendar.takesMyTime).map(calendar => calendar.id));
  const everything = new Set(state.meetings.flatMap(meeting => meeting.calendars));
  const theirs = state.meetings.filter(meeting => takesTime(meeting, everything) && isComing(card, meeting));
  const busy = [
    ...busySpans(state.meetings, mine, meeting => meeting.answer),
    ...theirs.map(meeting => meetingSpan(meeting, timeZone)),
  ];
  const slots: PlanSlot[] = [];
  const today = dayAt(now, timeZone);
  for (let day = today + 1; day <= today + PLAN_DAYS; day++) {
    const hours = { start: clock(day, PLAN_HOURS.from, timeZone), end: clock(day, PLAN_HOURS.to, timeZone) };
    for (const span of freeTime(hours, busy, state.meetingsKnown)) {
      if (span.kind !== "free") continue;
      const start = hours.start + Math.ceil((span.start - hours.start) / HALF_HOUR) * HALF_HOUR;
      if (start + length > span.end) continue;
      const mention = state.meetings.find(meeting => {
        const days = eventDays(meeting, timeZone);
        return !meeting.isCanceled && days.startDay <= day && day < days.endDay && mentions(meeting.title, card);
      });
      slots.push({ start, end: start + length, day, mention: mention ?? null });
      break;
    }
  }
  return slots;
}

/** Where a meeting can be planned, the best place first: one that takes my time and invites the guest. */
export function planCalendars(calendars: readonly PlanCalendar[]): PlanCalendar[] {
  const rank = (calendar: PlanCalendar) => Number(!calendar.takesMyTime) * 2 + Number(!calendar.sendsInvitations);
  return calendars.filter(calendar => calendar.canWrite).sort((a, b) => rank(a) - rank(b));
}

/** The address an invitation goes to, or null when nobody would send one. */
export const invitedEmail = (card: ContactCard, calendar: PlanCalendar): string | null =>
  calendar.sendsInvitations ? mainEmail(card)?.address ?? null : null;

/** How a block of a meeting looks: the same decision the calendar makes. */
export type MeetingLook = {
  /** Null when the viewer has none of its calendars any more. */
  calendar: PlanCalendar | null;
  /** The other calendars it is in. */
  others: PlanCalendar[];
  look: "certain" | "maybe" | "invitation" | "cancelled";
  isPast: boolean;
  /** Only an event still ahead has the soft gradient. */
  gradient: boolean;
};

export function meetingLook(meeting: Meeting, calendars: readonly PlanCalendar[], now: number, timeZone: string): MeetingLook {
  const order = calendars.map(calendar => calendar.id), all = new Set(order);
  const block = eventBlock(meeting, { order, shown: all, profile: null, takesMyTime: all }, now, { answer: meeting.answer });
  const isPast = meetingSpan(meeting, timeZone).end <= now;
  if (block?.kind !== "event") return { calendar: null, others: [], look: "certain", isPast, gradient: false };
  const calendarOf = (id: string) => calendars.find(calendar => calendar.id === id)!;
  return { calendar: calendarOf(block.calendarID), others: block.otherIDs.map(calendarOf), look: block.look, isPast, gradient: block.gradient };
}
