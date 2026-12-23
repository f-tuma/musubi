import { logger } from "@musubi/config";
import { getCalendarMembers } from "@musubi/db";
import { connectedUserIDs, notifyCalendarMembers } from "./handlers/stream";
import { recordMemberNoticeFailure } from "./metrics";

// Realtime messages about a change that is already saved. When one cannot be
// sent, the connected clients are asked to read again a little later.

const RETRY_DELAYS_MS = [1_000, 5_000, 30_000];
/** Reads that one message asks many clients for are spread over this time. */
const READ_SPREAD_MS = 3_000;

type Ports = {
  connected: () => string[];
  members: (calendarID: string) => Promise<{ userID: string }[]>;
  notify: (userIDs: string[], type: string, payload: Record<string, unknown>) => void;
  random: () => number;
  /** Run once after `ms`. */
  wait: (ms: number, run: () => void) => void;
};

export function createMemberNotices(ports: Ports) {
  /** What is not told yet. One retry at a time serves all of it. */
  let calendars = new Set<string>();
  let users = new Set<string>();
  let waiting = false;

  async function audience(calendarIDs: Iterable<string>, also: Iterable<string>) {
    const members = await Promise.all([...new Set(calendarIDs)].map((id) => ports.members(id)));
    return [...new Set([...also, ...members.flat().map((member) => member.userID)])];
  }

  /**
   * Later tries only ask to read again. The first message holds content, and by
   * then someone may have lost access to it or a newer message may be out.
   */
  function retry(attempt: number) {
    waiting = true;
    ports.wait(RETRY_DELAYS_MS[attempt]!, () => void (async () => {
      const [askedCalendars, askedUsers] = [calendars, users];
      calendars = new Set();
      users = new Set();
      try {
        const members = await audience(askedCalendars, askedUsers);
        ports.notify(members, "external_sync", { calendars: [...askedCalendars] });
      } catch (error) {
        if (attempt + 1 < RETRY_DELAYS_MS.length) {
          for (const id of askedCalendars) calendars.add(id);
          for (const id of askedUsers) users.add(id);
          failed("retrying", error);
          return retry(attempt + 1);
        }
        failed("gave_up", error);
        // Nobody can say who the members are, so every client reads what it may see.
        for (const userID of ports.connected()) {
          ports.wait(ports.random() * READ_SPREAD_MS, () => ports.notify([userID], "external_sync", {}));
        }
      }
      waiting = false;
      if (calendars.size || users.size) retry(0);
    })());
  }

  function failed(outcome: "gave_up" | "retrying", error: unknown) {
    recordMemberNoticeFailure(outcome);
    logger.error("realtime.members.notice_failed", {
      error: error instanceof Error ? error.message : String(error),
      outcome,
    });
  }

  /**
   * Tell the members of the calendars, and the users in `also`. It rejects when
   * this try fails, for a caller whose answer says so; the later tries are
   * arranged by then and need nothing from the caller.
   *
   * Members of the calendars that `except` finds are left out. It runs here, so
   * that its failure counts as one of the message.
   */
  return async function notifyMembersOf(
    calendarIDs: readonly string[],
    type: string,
    payload: Record<string, unknown>,
    also: readonly string[] = [],
    except?: () => Promise<readonly string[]>,
  ) {
    try {
      const told = await audience(calendarIDs, also);
      const leftOut = except && new Set(await audience(await except(), []));
      ports.notify(leftOut ? told.filter((id) => !leftOut.has(id)) : told, type, payload);
    } catch (error) {
      failed("retrying", error);
      for (const id of calendarIDs) calendars.add(id);
      for (const id of also) users.add(id);
      if (!waiting) retry(0);
      throw error;
    }
  };
}

export const notifyMembersOf = createMemberNotices({
  connected: connectedUserIDs,
  members: getCalendarMembers,
  notify: notifyCalendarMembers,
  random: Math.random,
  // A server that stops drops its connections, and that makes the clients read.
  wait: (ms, run) => void setTimeout(run, ms).unref(),
});

/**
 * Tell one user whose ID the caller already has, on all their devices. Members
 * of a calendar are told by `notifyMembersOf`, because reading them can fail.
 */
export function notifyUser(userID: string, type: string, payload: Record<string, unknown>) {
  notifyCalendarMembers([userID], type, payload);
}
