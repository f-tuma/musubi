import { assignCalendarShapes, calendarPigment } from "@musubi/design-system";
import type { Calendar, CalendarShape } from "@musubi/types";

/** What a block says about a calendar: its name, its colour and its sign. */
export type CalendarLook = { name: string; color: string; shape: CalendarShape };
export type CalendarLooks = ReadonlyMap<string, CalendarLook>;

/** The server gives every calendar its shape. One from another Musubi server
 * may come without, and gets it by the same rule here. */
export function calendarLooks(calendars: readonly Calendar[]): CalendarLooks {
  const shapes = assignCalendarShapes(calendars);
  return new Map(calendars.map(({ id, name, color, shape }) => [
    id,
    { name, color, shape: shape ?? shapes.get(id) ?? "circle" },
  ]));
}

/** A calendar's colour in time, for the `--pigment-*` variables of an element. */
export function pigmentInTime(color: string) {
  const name = `--calendar-${calendarPigment(color).name}`;
  return {
    flat: `var(${name})`,
    top: `var(${name}-top)`,
    bottom: `var(${name}-bottom)`,
    past: `var(${name}-past)`,
    ink: `var(${name}-ink)`,
    pastInk: `var(${name}-past-ink)`,
  };
}
