import { logger } from "@musubi/config";
import { getCalendarMembers, getGoogleMirrorReadCalendars, getTaskMirrorReadCalendars } from "@musubi/db";
import { connectedUserIDs, notifyCalendarMembers } from "./handlers/stream";
import { recordMemberNoticeFailure } from "./metrics";

// Realtime messages about a change that is already saved. When one cannot be
// sent, the connected clients are asked to read again a little later.

const RETRY_DELAYS_MS = [1_000, 5_000, 30_000];
/** Reads that one message asks many clients for are spread over this time. */
const READ_SPREAD_MS = 3_000;

type Payload = Record<string, unknown>;

type Ports = {
  connected: () => string[];
  /** The calendar and those that show events or tasks of it. */
  linked: (calendarID: string) => Promise<string[]>;
  members: (calendarID: string) => Promise<{ userID: string }[]>;
  notify: (userIDs: string[], type: string, payload: Payload) => void;
  random: () => number;
  /** Run once after `ms`. */
  wait: (ms: number, run: () => void) => void;
};

export function createMemberNotices(ports: Ports) {
  /** What is not told yet. One retry at a time serves all of it. */
  let calendars = new Set<string>();
  /** Calendars whose linked calendars are to be told as well. */
  let origins = new Set<string>();
  let users = new Set<string>();
  let waiting = false;

  /** Each person once, with those of the calendars they are in. */
  async function audience(calendarIDs: Iterable<string>, also: Iterable<string>) {
    const asked = [...new Set(calendarIDs)];
    const members = await Promise.all(asked.map((id) => ports.members(id)));
    const told = new Map([...also].map((userID) => [userID, new Set<string>()]));
    members.forEach((list, index) => list.forEach(({ userID }) => {
      told.set(userID, (told.get(userID) ?? new Set()).add(asked[index]!));
    }));
    return told;
  }

  async function linkedTo(calendarIDs: Iterable<string>) {
    return [...new Set((await Promise.all([...calendarIDs].map((id) => ports.linked(id)))).flat())];
  }

  /**
   * Later tries only ask to read again. The first message holds content, and by
   * then someone may have lost access to it or a newer message may be out. One
   * later try serves many messages, so it names no calendar: not everyone it
   * reaches may see each of them.
   */
  function retry(attempt: number) {
    waiting = true;
    ports.wait(RETRY_DELAYS_MS[attempt]!, () => void (async () => {
      const [askedCalendars, askedOrigins, askedUsers] = [calendars, origins, users];
      calendars = new Set();
      origins = new Set();
      users = new Set();
      try {
        const changed = [...askedCalendars, ...await linkedTo(askedOrigins)];
        ports.notify([...(await audience(changed, askedUsers)).keys()], "external_sync", {});
      } catch (error) {
        if (attempt + 1 < RETRY_DELAYS_MS.length) {
          for (const id of askedCalendars) calendars.add(id);
          for (const id of askedOrigins) origins.add(id);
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
      if (calendars.size || origins.size || users.size) retry(0);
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
   *
   * A payload that depends on who reads it is a function of the calendars, among
   * those told, that the reader is in.
   */
  async function notifyMembersOf(
    calendarIDs: readonly string[],
    type: string,
    payload: Payload | ((calendarIDs: ReadonlySet<string>) => Payload),
    also: readonly string[] = [],
    except?: () => Promise<readonly string[]>,
  ) {
    try {
      const told = await audience(calendarIDs, also);
      if (except) for (const userID of (await audience(await except(), [])).keys()) told.delete(userID);
      if (typeof payload !== "function") ports.notify([...told.keys()], type, payload);
      else for (const [userID, calendarIDs] of told) ports.notify([userID], type, payload(calendarIDs));
    } catch (error) {
      failed("retrying", error);
      for (const id of calendarIDs) calendars.add(id);
      for (const id of also) users.add(id);
      if (!waiting) retry(0);
      throw error;
    }
  }

  /**
   * Ask the user and the members of every calendar that shows rows of this one
   * to read again. Resolves to those calendars. Finding them is part of the
   * message: when it fails, the later tries find them again.
   */
  async function notifyReadersOf(calendarID: string, userID: string) {
    let readers: string[];
    try {
      readers = await linkedTo([calendarID]);
    } catch (error) {
      failed("retrying", error);
      origins.add(calendarID);
      users.add(userID);
      if (!waiting) retry(0);
      throw error;
    }
    await notifyMembersOf(readers, "external_sync", {}, [userID]);
    return readers;
  }

  return { notifyMembersOf, notifyReadersOf };
}

export const { notifyMembersOf, notifyReadersOf } = createMemberNotices({
  connected: connectedUserIDs,
  linked: async (calendarID) => (await Promise.all([
    getGoogleMirrorReadCalendars(calendarID), getTaskMirrorReadCalendars(calendarID),
  ])).flat(),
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
