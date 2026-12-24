import type { Event } from "@musubi/types";

/** The rows on screen that the server has not answered yet, each with the saved
 * row it stands for (null: a new event). A row leaves the list when its answer
 * arrives, or when the store replaces it. What outlives the app (the cache,
 * reminders, the widget) reads `confirmedEvents`, never the rows themselves. */
const savedRows = new WeakMap<Event, Event | null>();

/** `replaced` is the row `shown` takes the place of, which may itself be unanswered. */
export function showUnconfirmed(shown: Event, replaced: Event | undefined) {
  savedRows.set(shown, replaced ? savedRow(replaced) ?? null : null);
}

/** The server answered. Returns the saved row to go back to if it refused. */
export function answered(shown: Event): Event | undefined {
  const saved = savedRow(shown);
  savedRows.delete(shown);
  return saved;
}

function savedRow(event: Event): Event | undefined {
  const saved = savedRows.get(event);
  return saved === undefined ? event : saved ?? undefined;
}

/** The same array when every row is confirmed, so readers can compare it. */
export function confirmedEvents(events: Event[]): Event[] {
  return events.some((event) => savedRows.has(event))
    ? events.flatMap((event) => savedRow(event) ?? [])
    : events;
}

/** Newly loaded rows with the unanswered changes still in front of them. A change
 * gives way to a newer row, to a deletion and to lost access to its calendar. */
export function keepUnconfirmed(shown: Event[], loaded: Event[], calendars: { has(id: string): boolean }): Event[] {
  const rows = new Map(loaded.map((event) => [event.id, event]));
  let kept = false;
  for (const event of shown) {
    if (!savedRows.has(event)) continue;
    const saved = savedRow(event), row = rows.get(event.id);
    if (row && (row.revision ?? 0) > (event.revision ?? 0)) continue;
    if (saved ? !row || saved.calendars.some((id) => !row.calendars.includes(id))
      : event.calendars.some((id) => !calendars.has(id))) continue;
    savedRows.set(event, row ?? null);
    rows.set(event.id, event);
    kept = true;
  }
  return kept ? [...rows.values()] : loaded;
}

/** The rows when a calendar goes away: a change that touches it gives way to
 * what is saved. */
export function withoutChangesTouching(events: Event[], calendarID: string): Event[] {
  const touches = (event?: Event) => event?.calendars?.includes(calendarID);
  return events.flatMap((event) =>
    touches(event) || touches(savedRow(event)) ? savedRow(event) ?? [] : event);
}
