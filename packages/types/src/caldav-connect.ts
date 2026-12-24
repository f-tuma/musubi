/**
 * A CalDAV account that stays connected although some of its calendars could
 * not be read during the first import. It is an optional part of the answer
 * of `POST /api/v1/users/connections/caldav`: of a `400`, next to `error`,
 * which keeps the text older clients show, when a calendar failed; of a `200`
 * when calendars were only passed over because Musubi may not read them.
 * The `400` of `POST /api/v1/users/connections/sync` for one CalDAV account
 * (Try again) carries it too, naming each calendar still not read.
 * Older servers leave it out.
 */
/** Why a calendar was not read, stable for clients to decide by. `not_allowed`:
 * Musubi has no right to read it (such as one shared as free/busy only), which
 * only its sharing at the provider changes. Every other code is a failed read
 * that Try again can repeat. */
export const CALDAV_UNREAD_CODES = ["not_allowed", "credentials", "timeout", "busy", "unavailable", "changed", "failed"] as const;
export type CaldavUnreadCode = (typeof CALDAV_UNREAD_CODES)[number];

/** `reason` is the sentence to show, never to decide by. A code this client
 * does not know (from a newer server) is kept as `unknown`. */
export type CaldavUnreadCalendar = { name: string; code: CaldavUnreadCode | "unknown"; reason: string };

/** Whether a calendar of the account failed to be read, rather than only
 * being one that Musubi may not read. An unknown code counts as failed. */
export function caldavHasFailedCalendar(account: CaldavConnectedAccount): boolean {
  return account.unreadCalendars.some((calendar) => calendar.code !== "not_allowed");
}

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
  for (const entry of value.unreadCalendars as ({ name?: unknown; code?: unknown; reason?: unknown } | null)[]) {
    if (!text(entry?.name) || !text(entry?.reason)) return undefined;
    const known = (CALDAV_UNREAD_CODES as readonly unknown[]).includes(entry.code);
    unread.push({ name: entry.name, code: known ? (entry.code as CaldavUnreadCode) : "unknown", reason: entry.reason });
  }
  if (unread.length === 0) return undefined;
  return { id: value.id, readCalendars: value.readCalendars, unreadCalendars: unread };
}

/** A short title for what could not be read; the calendars follow it. */
export function caldavUnreadTitle(account: CaldavConnectedAccount): string {
  const count = account.unreadCalendars.length;
  if (account.readCalendars === 0) return count === 1 ? "The calendar could not be read" : "No calendar could be read";
  return count === 1 ? "1 calendar could not be read" : `${count} calendars could not be read`;
}

/** The title for the calendars named by a connect that succeeded: Musubi may
 * not read them (shared as free/busy only), which is not a failure. */
export function caldavNotAllowedTitle(account: CaldavConnectedAccount): string {
  const count = account.unreadCalendars.length;
  return count === 1 ? "Musubi may not read 1 calendar" : `Musubi may not read ${count} calendars`;
}

/**
 * What is still unread after the account was read again and answered success:
 * the calendars that the account no longer has. Success for one account says
 * that each calendar it has was read, so only a calendar missing from
 * `calendars` (the person's calendars after that read) stays, with its reason.
 * Calendars are matched by name, one for one, so a calendar of the same name
 * cannot vouch for two entries. Nothing left gives undefined.
 */
export function caldavStillUnread(
  account: CaldavConnectedAccount,
  calendars: readonly { accountId?: string | null; name: string; provider?: string | null }[],
): CaldavConnectedAccount | undefined {
  const present = new Map<string, number>();
  for (const calendar of calendars)
    if (calendar.provider === "caldav" && calendar.accountId === account.id)
      present.set(calendar.name, (present.get(calendar.name) ?? 0) + 1);
  const missing = account.unreadCalendars.filter((calendar) => {
    const left = present.get(calendar.name) ?? 0;
    if (left > 0) present.set(calendar.name, left - 1);
    return left === 0;
  });
  if (missing.length === 0) return undefined;
  const read = account.readCalendars + account.unreadCalendars.length - missing.length;
  return { id: account.id, readCalendars: read, unreadCalendars: missing };
}
