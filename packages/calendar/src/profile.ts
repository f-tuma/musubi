import type { Calendar, Event, PageConfigV1 } from "@musubi/types";

/** Which calendars a profile shows. A profile is stored as a Page. */
export type CalendarVisibility = PageConfigV1["calendarVisibility"];
type WithId = Pick<Calendar, "id">;

export const ALL_CALENDARS: CalendarVisibility = { hiddenCalendarIds: [], mode: "all" };

// `include` lists the shown ones; `all` shows everything except the explicitly
// hidden. Both intersect with the calendars that still exist, so an id the user
// lost access to just drops out of the view instead of erroring.
export function calendarIdsForVisibility(
  visibility: CalendarVisibility,
  calendars: readonly WithId[],
): string[] {
  const existing = calendars.map((calendar) => calendar.id);
  if (visibility.mode === "include") {
    return existing.filter((id) => visibility.calendarIds.includes(id));
  }
  return existing.filter((id) => !visibility.hiddenCalendarIds.includes(id));
}

/** The same mode with exactly these calendars on, so an "all" profile keeps getting new calendars. */
export function showOnlyCalendars(
  visibility: CalendarVisibility,
  shown: ReadonlySet<string>,
  calendars: readonly WithId[],
): CalendarVisibility {
  const existing = calendars.map((calendar) => calendar.id);
  if (visibility.mode === "include") {
    return { calendarIds: existing.filter((id) => shown.has(id)), mode: "include" };
  }
  return { hiddenCalendarIds: existing.filter((id) => !shown.has(id)), mode: "all" };
}

// Flip one calendar's visibility while keeping the config's current mode, so a
// default "all" page stays "all" (new calendars keep appearing) and a curated
// "include" page stays "include".
export function toggleCalendarVisibility(
  visibility: CalendarVisibility,
  calendarId: string,
  calendars: readonly WithId[],
): CalendarVisibility {
  const visible = new Set(calendarIdsForVisibility(visibility, calendars));
  if (!visible.delete(calendarId)) visible.add(calendarId);
  return showOnlyCalendars(visibility, visible, calendars);
}

export function visibilityEquals(left: CalendarVisibility, right: CalendarVisibility): boolean {
  if (left.mode !== right.mode) return false;
  const leftIds = left.mode === "include" ? left.calendarIds : left.hiddenCalendarIds;
  const rightIds = right.mode === "include" ? right.calendarIds : right.hiddenCalendarIds;
  if (leftIds.length !== rightIds.length) return false;
  const sortedRight = [...rightIds].sort();
  return [...leftIds].sort().every((id, index) => id === sortedRight[index]);
}

export const PAGE_ITEM_TYPES = ["events", "tasks", "meetings"] as const;
export type PageItemType = (typeof PAGE_ITEM_TYPES)[number];

export function pageItemTypes(filters: PageConfigV1["filters"]): readonly PageItemType[] {
  return filters.find((filter) => filter.type === "item-types")?.value ?? PAGE_ITEM_TYPES;
}

export function eventItemType(event: Event): PageItemType {
  return event.isMeeting || event.hasAttendees ? "meetings" : "events";
}
