import { useEffect } from "react";
import { dayDelta } from "./date-key";

/** Where an event was opened from: the occurrence pressed and the day it was on. */
type EventPlace = { eventId?: string; occurrenceId?: string; day: string };

// One editor route is open at a time, and it is not a child of the calendar it
// returns to, so the place is handed over in this tab like the draft baseline.
let opened: EventPlace | undefined;
let waiting: { place: EventPlace; focused?: HTMLElement } | undefined;
let calendarSettled = false;

const dayAttributes = ["data-day-key", "data-time-grid-column", "data-agenda-date", "data-week-block-day"];

function dayOf(element: Element) {
  for (const attribute of dayAttributes) {
    const day = element.closest(`[${attribute}]`)?.getAttribute(attribute);
    if (day) return day;
  }
}

/** Call before the editor route replaces the surface the event was opened in. */
export function rememberEventPlace(eventId: string, occurrenceId: string, day: string, trigger: Element | null) {
  opened = { eventId, occurrenceId, day: (trigger && dayOf(trigger)) ?? day };
}

function findTarget({ eventId, occurrenceId, day }: EventPlace, settled: boolean): HTMLElement | undefined {
  const area = document.querySelector<HTMLElement>("[data-calendar-area]");
  if (!area) return;
  const events = [...area.querySelectorAll<HTMLElement>("[data-calendar-event]")]
    .filter((element) => element.getClientRects().length > 0)
    .map((element) => {
      const elementDay = dayOf(element);
      return {
        element,
        id: element.dataset.calendarEvent!,
        distance: elementDay ? Math.abs(dayDelta(day, elementDay)) : Number.MAX_SAFE_INTEGER,
      };
    })
    .sort((a, b) => a.distance - b.distance);
  // Occurrence ids are the master's id followed by "_" and the original start.
  const same = eventId ? events.filter(({ id }) => id === eventId || id.startsWith(`${eventId}_`)) : [];
  const own = same.find(({ id }) => id === occurrenceId) ?? same[0];
  if (own) return own.element;
  const cell = area.querySelector<HTMLElement>(`[data-day-key="${day}"], [data-time-grid-column="${day}"]`);
  if (cell || !settled) return cell ?? undefined;
  return events[0]?.element ?? area.querySelector<HTMLElement>('[data-day-key][tabindex="0"], [data-time-grid-column]') ?? area;
}

function focusPlace(place: EventPlace, settled: boolean) {
  const target = findTarget(place, settled);
  if (target && target !== document.activeElement) {
    // An event scrolls into view; a day or the whole calendar is already the
    // view the person left, so it keeps its scroll position.
    target.focus({ preventScroll: !target.hasAttribute("data-calendar-event") });
  }
  return target;
}

/**
 * Focus the event in the calendar once its editor route has closed: the same
 * occurrence, else the nearest one of its series, else the day it was on, else
 * the nearest event. While the calendar is still loading the change,
 * `useEventReturnFocus` keeps the choice up to date.
 */
export function returnFocusToEvent(eventId: string | undefined, day: string) {
  const place = opened && opened.eventId === eventId ? opened : { eventId, day };
  opened = undefined;
  const focused = focusPlace(place, calendarSettled);
  waiting = calendarSettled ? undefined : { place, focused };
}

/** `settled`: the calendar is on screen, in the range it returned to, with nothing left to load. */
export function useEventReturnFocus(settled: boolean) {
  useEffect(() => {
    calendarSettled = settled;
    if (!waiting) return;
    const { focused, place } = waiting;
    const active = document.activeElement;
    // A reload can replace the focused event's element, which drops focus to the
    // body. Any other change of focus is the person's own and ends the return.
    const lost = active === document.body && !focused?.isConnected;
    if (!lost && active !== focused) {
      waiting = undefined;
      return;
    }
    const next = focusPlace(place, settled);
    waiting = settled ? undefined : { place, focused: next };
  });
  useEffect(() => () => {
    calendarSettled = false;
    waiting = undefined;
  }, []);
}
