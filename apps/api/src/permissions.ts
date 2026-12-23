import { getEventCalendarsSeenBy, getUserRoleForCalendar } from "@musubi/db";
import { CalendarAction, ForbiddenError, NotFoundError, can } from "@musubi/types";

// Server-side authorization gate. Throws 403 if the user's role on the calendar
// doesn't permit the action. This is the real boundary — the client UI gating is
// only cosmetic.
export async function assertCan(userID: string, calendarID: string, action: CalendarAction) {
  const role = await getUserRoleForCalendar(userID, calendarID);
  if (!can(role, action)) {
    throw new ForbiddenError(`You don't have permission to ${action} on this calendar.`);
  }
}

// Non-throwing check — for when you need to branch on permission rather than
// reject the whole request (e.g. unlink only the calendars the user can edit).
export async function canDo(userID: string, calendarID: string, action: CalendarAction): Promise<boolean> {
  const role = await getUserRoleForCalendar(userID, calendarID);
  return can(role, action);
}

// Event-scoped gate for VIEWING: the user must be a member of some calendar the
// event is linked to. Returns those calendars (callers usually need them next).
// An event the user cannot see and one that does not exist give the same answer.
export async function assertCanViewEvent(userID: string, eventID: string): Promise<string[]> {
  const eventCalendars = await getEventCalendarsSeenBy(userID, eventID);
  if (!eventCalendars) throw new NotFoundError("Event not found...");
  return eventCalendars;
}
