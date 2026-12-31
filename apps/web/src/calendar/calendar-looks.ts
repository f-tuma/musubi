import { assignCalendarShapes, calendarPigment } from "@musubi/design-system";
import type { Calendar, CalendarShape } from "@musubi/types";
import type { CSSProperties } from "react";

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

/** A calendar's colour in time, for `pigment-*` utilities below this element. */
export function pigmentVars(color: string | undefined): CSSProperties | undefined {
  if (color === undefined) return undefined;
  const { name } = calendarPigment(color);
  return {
    "--pigment": `var(--calendar-${name})`,
    "--pigment-top": `var(--calendar-${name}-top)`,
    "--pigment-bottom": `var(--calendar-${name}-bottom)`,
    "--pigment-past": `var(--calendar-${name}-past)`,
    "--pigment-ink": `var(--calendar-${name}-ink)`,
    "--pigment-past-ink": `var(--calendar-${name}-past-ink)`,
  } as CSSProperties;
}
