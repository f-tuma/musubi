/**
 * A CalDAV account that stays connected although some of its calendars could
 * not be read during the first import. It is an optional part of the error
 * answer of `POST /api/v1/users/connections/caldav`, next to `error`, which
 * keeps the text older clients show. Older servers leave it out.
 */
export type CaldavUnreadCalendar = { name: string; reason: string };

export type CaldavConnectedAccount = {
  id: string;
  /** Calendars of this account that were read. */
  readCalendars: number;
  unreadCalendars: CaldavUnreadCalendar[];
};

const text = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;

/**
 * The connected account from the body of a failed CalDAV connect, if the
 * server sent one. Anything else, such as the answer of an older server,
 * yields nothing, and the caller shows `error` as before.
 */
export function caldavConnectedAccount(body: unknown): CaldavConnectedAccount | undefined {
  const value = (body as { connectedAccount?: unknown } | null | undefined)?.connectedAccount as
    | { id?: unknown; readCalendars?: unknown; unreadCalendars?: unknown }
    | null
    | undefined;
  if (!value || !text(value.id) || !Array.isArray(value.unreadCalendars)) return undefined;
  if (typeof value.readCalendars !== "number" || !Number.isInteger(value.readCalendars) || value.readCalendars < 0) return undefined;
  const unread: CaldavUnreadCalendar[] = [];
  for (const entry of value.unreadCalendars as ({ name?: unknown; reason?: unknown } | null)[]) {
    if (!text(entry?.name) || !text(entry?.reason)) return undefined;
    unread.push({ name: entry.name, reason: entry.reason });
  }
  if (unread.length === 0) return undefined;
  return { id: value.id, readCalendars: value.readCalendars, unreadCalendars: unread };
}

/** One line that names what could not be read, for a notice or an alert. */
export function caldavUnreadSummary(account: CaldavConnectedAccount): string {
  const names = account.unreadCalendars.map((calendar) => `“${calendar.name}”`).join(", ");
  return account.readCalendars === 0
    ? `Connected, but no calendar could be read: ${names}.`
    : `Connected, but ${account.unreadCalendars.length === 1 ? "one calendar" : `${account.unreadCalendars.length} calendars`} could not be read: ${names}.`;
}
