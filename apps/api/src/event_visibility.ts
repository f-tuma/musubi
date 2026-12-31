import { getUserRoleForCalendar } from "@musubi/db";

export type NamesCalendars = { calendars: string[]; event?: { calendars: string[] } };

/** An event, or an answer that carries one, for someone who is in the calendars
 * that `sees` accepts. It names no other calendar the event is in. */
export function shownWith<T extends NamesCalendars>(told: T, sees: (calendarID: string) => boolean): T {
  return {
    ...told,
    calendars: told.calendars.filter(sees),
    ...(told.event ? { event: { ...told.event, calendars: told.event.calendars.filter(sees) } } : {}),
  };
}

/** The calendars among these that the person is not in. */
export async function calendarsHiddenFrom(userID: string, calendarIDs: string[]) {
  const roles = await Promise.all(calendarIDs.map((id) => getUserRoleForCalendar(userID, id)));
  return calendarIDs.filter((_id, index) => !roles[index]);
}

/** The calendars among these that a person choosing calendars could not have
 * meant: they are not in them, or their client had not loaded them. A client
 * from before `knownCalendars` does not say what it had loaded. */
export async function calendarsUnknownTo(userID: string, calendarIDs: string[], known?: string[]) {
  const hidden = await calendarsHiddenFrom(userID, calendarIDs);
  const loaded = known && new Set(known.map((id) => id.toLowerCase()));
  return calendarIDs.filter((id) => hidden.includes(id) || (loaded && !loaded.has(id)));
}

/** An event, or an answer that carries one, as this person may see it. */
export async function shownTo<T extends NamesCalendars>(userID: string, told: T): Promise<T> {
  const named = [...new Set([...told.calendars, ...(told.event?.calendars ?? [])])];
  const hidden = await calendarsHiddenFrom(userID, named);
  return shownWith(told, (id) => !hidden.includes(id));
}
