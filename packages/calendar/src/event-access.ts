import { can, type Calendar, type Event } from "@musubi/types";
import { isCalendarTask } from "./task-calendar";

/**
 * What a person may do with events, equal to the server's event_permissions.ts
 * except for one case: the server also lets the owner of a connected account try
 * a calendar that the provider reports as read-only, and the provider decides.
 * Clients show it as read-only until discovery reports write access, which
 * raises the role they read here.
 */
export function eventCalendarEditable(calendar: Calendar | undefined): boolean {
  return can(calendar?.role, "editEvents");
}

/** Where the person may put an event. */
export function eventCalendarOffered(calendar: Calendar): boolean {
  return calendar.supportsEvents !== false && eventCalendarEditable(calendar);
}

/** The home calendar decides. An event without one belongs to its creator and to the editors of its calendars. */
export function eventEditable(event: Event, calendars: readonly Calendar[], userID: string | undefined): boolean {
  if (isCalendarTask(event)) return false;
  if (event.originCalendarID) return eventCalendarEditable(calendars.find(calendar => calendar.id === event.originCalendarID));
  return event.creatorID === userID || eventRemovable(event, calendars);
}

/** Removing takes the event out of the calendars the person may edit, so there must be one. */
export function eventRemovable(event: Event, calendars: readonly Calendar[]): boolean {
  return !isCalendarTask(event) && calendars.some(calendar => event.calendars.includes(calendar.id) && eventCalendarEditable(calendar));
}

/** Whether removing is sure to delete the event. A person receives only the calendars they are in,
 * so without its home among them the event may live on in others, and only the server can tell. */
export function eventRemovedWhole(event: Event, calendars: readonly Calendar[]): boolean {
  return !!event.originCalendarID && event.calendars.includes(event.originCalendarID) && event.calendars.every(id => eventCalendarEditable(calendars.find(calendar => calendar.id === id)));
}
