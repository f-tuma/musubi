import { SyncReadWorkChanged } from "@musubi/db";
import { BadRequestError, CALDAV_NOT_ALLOWED_REASON, type CaldavConnectedAccount, type CaldavUnreadCalendar } from "@musubi/types";
import { isTransientSyncError, ProviderAuthError } from "./errors";
import { syncDeferral } from "./sync_outcome";

/** What one user-triggered sync read, filled in while its accounts finish:
 * calendars read, calendars it may no longer read, calendars whose read
 * failed, with the error, and calendars discovery passed over because they
 * may not be read, which includes the lost ones after their first sync. */
export type CalendarReadReport = {
  read: number;
  lost: string[];
  failed: { name: string; error: unknown }[];
  passedOver: string[];
};

export const emptyCalendarReadReport = (): CalendarReadReport => ({ read: 0, lost: [], failed: [], passedOver: [] });

/** Thrown only after every other calendar was read. The message reaches the
 * logs, so the calendar names are only in `notice`, which the person reads. */
export class CalendarReadAccessLost extends Error {
  readonly notice: string;
  constructor({ read, lost }: Pick<CalendarReadReport, "read" | "lost">) {
    super("Read access to a calendar was lost during the sync.");
    this.name = "CalendarReadAccessLost";
    this.notice = [
      `Musubi can no longer read the calendar${lost.length > 1 ? "s" : ""} ${lost.map((name) => `“${name}”`).join(", ")}.`,
      ...(read ? ["Your other calendars are connected."] : []),
      "Check the sharing settings at your calendar provider.",
    ].join(" ");
  }
}

/** The answer to a connect whose first sync failed. A changed read source is
 * internal control flow, so its message is not shown. */
export function initialSyncError(intro: string, error: unknown): Error {
  if (error instanceof CalendarReadAccessLost) return error;
  if (error instanceof SyncReadWorkChanged)
    return new BadRequestError(`${intro} Please try again.`);
  return new BadRequestError(
    error instanceof Error ? `${intro} ${error.message}` : intro,
  );
}

/** A fixed sentence per kind of failure. The error itself can carry the
 * provider's answer or an address, so none of its text reaches the person. */
function unreadReason(error: unknown): string {
  if (syncDeferral(error)) return "The server asked Musubi to wait. Try again later.";
  if (error instanceof SyncReadWorkChanged) return "It changed while it was being read.";
  if (error instanceof ProviderAuthError) return "The server did not accept the password for it.";
  if (isTransientSyncError(error)) return "The server did not answer. Try again later.";
  return "Musubi could not read it.";
}

export function unreadCalendars(report: CalendarReadReport): CaldavUnreadCalendar[] {
  return [
    ...[...report.lost, ...report.passedOver].map((name) => ({ name, reason: CALDAV_NOT_ALLOWED_REASON })),
    ...report.failed.map(({ name, error }) => ({ name, reason: unreadReason(error) })),
  ];
}

/** A connect whose account was saved while some of its calendars were not
 * read, or a Try again of one CalDAV account that left calendars unread. The answer keeps the status and text of `answer`, which older clients
 * show, and adds the account for the clients that read it. */
export class ConnectedWithUnreadCalendars extends Error {
  constructor(
    readonly answer: Error,
    readonly connectedAccount: CaldavConnectedAccount,
  ) {
    super(answer.message);
    this.name = "ConnectedWithUnreadCalendars";
  }
}
