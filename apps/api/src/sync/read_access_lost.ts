import { SyncReadWorkChanged } from "@musubi/db";
import { BadRequestError, type CaldavConnectedAccount, type CaldavUnreadCalendar, type CaldavUnreadCode } from "@musubi/types";
import { DavReadResponseError } from "./caldav_properties";
import { ProviderEventWriteError } from "./event_write";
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

/** The fixed sentence of each reason code. The error itself can carry the
 * provider's answer or an address, so none of its text reaches the person. */
const unreadSentence: Record<CaldavUnreadCode, string> = {
  not_allowed: "Musubi is not allowed to read it.",
  credentials: "The server did not accept the password for it.",
  timeout: "The server did not answer in time. Try again later.",
  busy: "The server asked Musubi to wait. Try again later.",
  unavailable: "The server is unavailable. Try again later.",
  changed: "It changed while it was being read.",
  failed: "Musubi could not read it.",
};

// Connection failures under a calendar read, by the code on the error's cause chain.
const TIMEOUT_CODES = new Set(["ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"]);
const UNAVAILABLE_CODES = new Set(["EAI_AGAIN", "ENOTFOUND", "ECONNRESET", "ECONNREFUSED", "ECONNABORTED", "EPIPE",
  "EHOSTUNREACH", "ENETUNREACH", "UND_ERR_SOCKET"]);

/** The HTTP status a calendar read failed with: a DAV listing that did not
 * answer 207, or a request the provider refused. */
function httpStatus(error: unknown): number | undefined {
  if (error instanceof DavReadResponseError) return error.cause.httpStatus;
  if (error instanceof ProviderEventWriteError) return error.providerStatus;
  return undefined;
}

function unreadCode(error: unknown): CaldavUnreadCode {
  if (syncDeferral(error)) return "busy";
  if (error instanceof SyncReadWorkChanged) return "changed";
  const status = httpStatus(error);
  if (status === 401) return "credentials";
  if (status === 408) return "timeout";
  if (status === 429) return "busy";
  if (status !== undefined && status >= 500 && status <= 599) return "unavailable";
  for (let cursor: unknown = error, depth = 0; cursor instanceof Error && depth < 4; cursor = (cursor as { cause?: unknown }).cause, depth++) {
    const code = (cursor as { code?: unknown }).code;
    if (typeof code === "string" && TIMEOUT_CODES.has(code)) return "timeout";
    if (typeof code === "string" && UNAVAILABLE_CODES.has(code)) return "unavailable";
  }
  return "failed";
}

const unread = (name: string, code: CaldavUnreadCode): CaldavUnreadCalendar => ({ name, code, reason: unreadSentence[code] });

export function unreadCalendars(report: CalendarReadReport): CaldavUnreadCalendar[] {
  return [
    ...[...report.lost, ...report.passedOver].map((name) => unread(name, "not_allowed")),
    ...report.failed.map(({ name, error }) => unread(name, unreadCode(error))),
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
