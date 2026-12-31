import { calendarPigment } from "@musubi/design-system";
import { Calendar, Event } from "@musubi/types";
import { colors } from "@/constants/theme";

/** What an event is filled with, and the text on it. */
export type EventPigment = { color: string; ink: string };

// Event display color follows its origin (home) calendar, live — so recoloring a
// calendar recolors its events. Falls back to the first linked calendar, then a
// neutral, when the origin calendar isn't loaded.
export function eventPigment(event: Event, calendarById: Map<string, Calendar>): EventPigment {
  const calendar = calendarById.get(event.originCalendarID ?? event.calendars[0] ?? "")
    ?? calendarById.get(event.calendars[0] ?? "");
  return calendar
    ? calendarPigment(calendar.color)
    : { color: colors.surfaceUnloaded, ink: colors.textPrimary };
}
