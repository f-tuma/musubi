import { SyncReadWorkChanged } from "@musubi/db";
import { BadRequestError } from "@musubi/types";

/** What one user-triggered sync read, filled in while its accounts finish. */
export type CalendarReadReport = { read: number; lost: string[] };

/** Thrown only after every other calendar was read. The message reaches the
 * logs, so the calendar names are only in `notice`, which the person reads. */
export class CalendarReadAccessLost extends Error {
  readonly notice: string;
  constructor({ read, lost }: CalendarReadReport) {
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
