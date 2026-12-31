import type { Event } from "@musubi/types";

export type BlockEvent = Pick<Event, "start" | "end" | "isAllDay" | "isCanceled" | "calendars" | "originCalendarID">;

/** What the viewer sees and chose. Only calendars the viewer has are listed. */
export type ViewerCalendars = {
  /** Every calendar of the viewer, in the order of the left column. */
  order: readonly string[];
  /** The ones turned on now. */
  shown: ReadonlySet<string>;
  /** The calendars of the open profile, or null when the viewer has no choice of profiles. */
  profile: ReadonlySet<string> | null;
  /** The ones that take the viewer's time. Not stored yet: `takesMyTimeByDefault` fills it. */
  takesMyTime: ReadonlySet<string>;
};

/** What the event data does not carry yet. Left out, the event is a plain certain one. */
export type EventFacts = {
  /** The viewer's answer to an invitation. Default "accepted", also for events without guests. */
  answer?: "accepted" | "maybe" | "unanswered" | "declined";
  /** Someone else's time without the details. Default false. */
  privateBusy?: boolean;
  /** The viewer has to decide something, such as a change that was refused. Default false. */
  needsDecision?: boolean;
  /** When the oldest change that still waits to be sent was made. Default none. */
  waitingSince?: number | null;
};

/** `elapsed` is the share of the event that has passed, 0 to 1. */
export type TimePhase =
  | { is: "ahead" }
  | { is: "running"; elapsed: number }
  | { is: "past" };

export type EventBlock =
  | {
      kind: "event";
      /** Gives the block its colour and first shape. */
      calendarID: string;
      /** Where the event belongs, or null when the viewer does not see that calendar. */
      homeID: string | null;
      /** Other calendars that show it and are on, in the order of the left column. */
      otherIDs: string[];
      /** An invitation is white with a dashed edge, a maybe is coloured with one,
       * a cancelled event is faded and struck through. */
      look: "certain" | "maybe" | "invitation" | "cancelled";
      /** The one sign before the title. */
      sign: "attention" | "waiting" | null;
      /** Null for all-day events: `packDayBars` says which of their days passed. */
      phase: TimePhase | null;
      /** The soft gradient of what is still to come. */
      gradient: boolean;
    }
  /** Someone else's private time: grey, with its time, no title and no shape. */
  | { kind: "busy"; phase: TimePhase | null }
  /** My time from a calendar outside the open profile: no title, no shape. */
  | { kind: "outside-profile"; phase: TimePhase };

/** A change that is sent within a second gets no sign. */
const WAITING_SIGN_AFTER = 1_000;

export function timePhase(start: number, end: number, now: number): TimePhase {
  if (end <= now) return { is: "past" };
  if (start > now) return { is: "ahead" };
  return { is: "running", elapsed: (now - start) / (end - start) };
}

/** Where an event is, its home first, each calendar once. */
function eventCalendarIDs(event: Pick<BlockEvent, "calendars" | "originCalendarID">): string[] {
  return [...new Set(event.originCalendarID ? [event.originCalendarID, ...event.calendars] : event.calendars)];
}

/** Whether an event takes the viewer's time. An event in several calendars does
 * when one of them does, whether or not that calendar is on. All-day events,
 * cancelled ones and invitations without a yes or maybe never do. */
export function takesTime(
  event: BlockEvent,
  takesMyTime: ReadonlySet<string>,
  answer: EventFacts["answer"] = "accepted",
): boolean {
  return !event.isAllDay && !event.isCanceled
    && (answer === "accepted" || answer === "maybe")
    && eventCalendarIDs(event).some(id => takesMyTime.has(id));
}

/** What the calendar draws for one event, or null when it draws nothing. */
export function eventBlock(
  event: BlockEvent,
  calendars: ViewerCalendars,
  now: number,
  facts: EventFacts = {},
): EventBlock | null {
  const { answer = "accepted", privateBusy = false, needsDecision = false, waitingSince = null } = facts;
  if (answer === "declined") return null;
  const phase = event.isAllDay ? null : timePhase(event.start.getTime(), event.end.getTime(), now);
  const ids = eventCalendarIDs(event);
  const shown = calendars.order.filter(id => ids.includes(id) && calendars.shown.has(id));

  if (shown.length === 0) {
    // A calendar of the open profile that is only turned off stays silent.
    const outside = calendars.profile !== null && !ids.some(id => calendars.profile!.has(id));
    return outside && phase && phase.is !== "past" && answer === "accepted" && takesTime(event, calendars.takesMyTime, answer)
      ? { kind: "outside-profile", phase }
      : null;
  }
  if (privateBusy) return { kind: "busy", phase };

  const home = event.originCalendarID;
  const calendarID = home && shown.includes(home) ? home : shown[0];
  const look = event.isCanceled ? "cancelled"
    : answer === "unanswered" ? "invitation"
    : answer === "maybe" ? "maybe"
    : "certain";
  return {
    kind: "event",
    calendarID,
    homeID: home && calendars.order.includes(home) ? home : null,
    otherIDs: shown.filter(id => id !== calendarID),
    look,
    sign: needsDecision ? "attention"
      : waitingSince !== null && now - waitingSince > WAITING_SIGN_AFTER ? "waiting"
      : null,
    phase,
    gradient: phase !== null && phase.is !== "past" && (look === "certain" || look === "maybe"),
  };
}

/** Below this width a block has its own shape only, and below the second only its colour. */
export const ONE_SHAPE_BELOW = 96;
export const COLOUR_ONLY_BELOW = 48;

export type BlockMarks = {
  /** The shape in the colour of the block's text. */
  first: string | null;
  /** The shapes on the light pad. */
  others: string[];
  /** The number after them, 0 for none. */
  more: number;
};

/**
 * The calendar shapes that fit a block. A tall block has a corner for three
 * things, a single line (an all-day bar, a row of the month) room for one after
 * the title. The phone's week always has the first shape alone, however narrow.
 */
export function blockMarks(
  block: { calendarID: string; otherIDs: readonly string[] },
  room: { width: number; singleLine?: boolean } | "phone-week",
): BlockMarks {
  const first = block.calendarID, others = block.otherIDs;
  if (room === "phone-week") return { first, others: [], more: 0 };
  if (room.width < COLOUR_ONLY_BELOW) return { first: null, others: [], more: 0 };
  if (room.width < ONE_SHAPE_BELOW) return { first, others: [], more: 0 };
  const most = room.singleLine ? 1 : 2;
  if (others.length <= most) return { first, others: [...others], more: 0 };
  const kept = most - 1;
  return { first, others: others.slice(0, kept), more: others.length - kept };
}

/** The shapes under a day of the phone's strip: each calendar once, in the order
 * of the left column, and from four of them two shapes and a plus. */
export function dayStripMarks(
  blocks: readonly (EventBlock | null)[],
  order: readonly string[],
): { calendarIDs: string[]; plus: boolean } {
  const used = new Set(blocks.flatMap(block => (block?.kind === "event" ? [block.calendarID] : [])));
  const calendarIDs = order.filter(id => used.has(id));
  return calendarIDs.length > 3 ? { calendarIDs: calendarIDs.slice(0, 2), plus: true } : { calendarIDs, plus: false };
}
