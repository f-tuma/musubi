import { isCalendarTask, type CalendarTask } from "@musubi/calendar";
import { eventBlock, type EventBlock, type EventFacts, type ViewerCalendars } from "@musubi/calendar/view";
import { assignCalendarShapes, calendarTokens, nearestCalendarColor, type CalendarColorTokens } from "@musubi/design-system";
import { takesMyTimeByDefault, type Calendar, type CalendarShape, type Event } from "@musubi/types";
import { useMemo } from "react";
import { useStore } from "zustand";
import { changedId } from "@/components/WaitingMark";
import { activeScheme } from "@/constants/theme";
import { sortCalendars } from "@/lib/calendarOrder";
import { eventChanges } from "@/services/eventChanges";
import { taskChanges } from "@/services/taskChanges";
import { useCalendarsStore } from "@/store/useCalendarsStore";
import { useSettingsStore } from "@/store/useSettingsStore";

export type CalendarSign = Readonly<{ name: string; shape: CalendarShape; tones: CalendarColorTokens }>;

/** What the calendar draws for one item. A task has its own look and no block. */
export type Drawn = {
  /** What a tap opens, when it is not `event` itself. */
  opens?: Event;
} & (
  | { event: Event; block: EventBlock; task: null }
  | { event: CalendarTask; block: null; task: CalendarTask["calendarTask"] }
);

export type CalendarItemType = "events" | "tasks" | "meetings";
const itemType = (event: Event): CalendarItemType =>
  isCalendarTask(event) ? "tasks" : event.isMeeting || event.hasAttendees ? "meetings" : "events";

/** The person who looks: their calendars, choices and changes on the way. */
export type Viewer = Readonly<{
  calendars: ViewerCalendars;
  /** What the calendar draws for an item, or null when it draws nothing. */
  draw: (event: Event, now: number) => Drawn | null;
  /** Position in the left column. */
  indexOf: (event: Event) => number;
  sign: (calendarID: string) => CalendarSign | undefined;
  timeZone: string;
}>;

type Changes = Readonly<{ failed: ReadonlySet<string>; since: ReadonlyMap<string, number> }>;

/** Which items have a change that failed, and since when the others wait. */
function useChanges(): Changes {
  const read = (changes: typeof eventChanges | typeof taskChanges) => ({ state }: ReturnType<typeof changes.store.getState>) => {
    const waiting = new Set(changes.waiting(state));
    const failed = changes.failed(state).map(({ op }) => op.entity);
    const since = state.ops.filter((op) => waiting.has(op.entity)).map((op) => [op.entity, op.since]);
    // As text, so that only a different answer renders again.
    return JSON.stringify([failed, since]);
  };
  const events = useStore(eventChanges.store, read(eventChanges));
  const tasks = useStore(taskChanges.store, read(taskChanges));
  return useMemo(() => {
    const failed = new Set<string>();
    const since = new Map<string, number>();
    for (const text of [events, tasks]) {
      const [refused, waiting] = JSON.parse(text) as [string[], [string, number][]];
      refused.forEach((id) => failed.add(id));
      waiting.forEach(([id, at]) => since.set(id, Math.min(at, since.get(id) ?? Infinity)));
    }
    return { failed, since };
  }, [events, tasks]);
}

/** The signs of calendars. A shape the server has not given out yet is assigned here. */
export function calendarSigns(calendars: readonly Calendar[]): Map<string, CalendarSign> {
  const assigned = assignCalendarShapes(calendars);
  return new Map(calendars.map((calendar) => [calendar.id, {
    name: calendar.name,
    shape: calendar.shape ?? assigned.get(calendar.id) ?? "circle",
    tones: calendarTokens[activeScheme][nearestCalendarColor(calendar.color)],
  }]));
}

/** The stored choice. A server from before it leaves the choice out. */
const takesMyTime = (calendar: Calendar) =>
  calendar.takesMyTime ?? takesMyTimeByDefault({ providerAccessRole: null, role: calendar.role ?? "" });

export function useViewer(shown: ReadonlySet<string>, profile: ReadonlySet<string> | null, types: ReadonlySet<CalendarItemType>): Viewer {
  const stored = useCalendarsStore((state) => state.calendars);
  const saved = useSettingsStore((state) => state.calendarOrder);
  const changes = useChanges();
  return useMemo(() => {
    const calendars = sortCalendars(stored, saved);
    const signs = calendarSigns(calendars);
    const order = calendars.map(({ id }) => id);
    const position = new Map(order.map((id, index) => [id, index]));
    const viewer: ViewerCalendars = {
      order, profile, shown,
      takesMyTime: new Set(calendars.filter(takesMyTime).map(({ id }) => id)),
    };
    const factsOf = (event: Event): EventFacts => {
      const id = changedId(event);
      return { needsDecision: changes.failed.has(id), waitingSince: changes.since.get(id) ?? null };
    };
    return {
      calendars: viewer,
      draw(event, now) {
        if (!types.has(itemType(event))) return null;
        if (isCalendarTask(event)) {
          return event.calendars.some((id) => shown.has(id)) ? { block: null, event, task: event.calendarTask } : null;
        }
        const block = eventBlock(event, viewer, now, factsOf(event));
        return block && { block, event, task: null };
      },
      indexOf: (event) => Math.min(...[event.originCalendarID, ...event.calendars].map((id) => position.get(id ?? "") ?? order.length)),
      sign: (id) => signs.get(id),
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    };
  }, [stored, saved, shown, profile, types, changes]);
}
