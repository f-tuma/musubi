import { withSeriesEditIntent } from "@musubi/calendar";
import { editedEvent, EventMutationError, type Event, type EventWriteRequest } from "@musubi/types";
import { isUnanswered } from "./change-store";

/** Part of a series becomes an event of its own: the series is cut, then the part is created. */
export type SplitRequest = Readonly<{
  master: Event;
  part: EventWriteRequest;
  /** The rule of the series without the part. */
  rule: string;
}>;

/** What the server holds once both writes are confirmed. */
export type SavedSplit = Readonly<{ master: Event; part: Event }>;

export type SeriesSplit = ReturnType<typeof createSeriesSplit>;

/** Someone else may write to the series in between; more often than this it is left to the person. */
const MAX_REBASES = 3;

/**
 * The series side of a split. The server has no single request for it, so the
 * cut can be repeated after a lost answer and taken back when the part is
 * refused: an occurrence is never missing from both.
 */
export function createSeriesSplit(request: SplitRequest, send: (event: EventWriteRequest, key: string) => Promise<Event>) {
  const { part, rule } = request;
  const whole = request.master.recurrence!;
  /** The series as the server last returned it. */
  let master = request.master;
  let state: "cut" | "mending" | "whole" = "whole";
  /** An answer to the cut was lost, so it may have been made. */
  let unsure = false;
  /** Why the part is being put back. */
  let refusal = "";
  /** One key for one body, until its answer is known. */
  let key: string | undefined;

  async function setRule(recurrence: string) {
    for (let rebases = 0; ; rebases++) {
      key ??= crypto.randomUUID();
      const [write] = withSeriesEditIntent({
        creates: recurrence === rule ? [part] : [],
        // The part was made from the calendars of the series as it was then.
        updates: [{ ...editedEvent(master, { ...master, recurrence }), knownCalendars: request.master.calendars }],
      }).updates;
      try {
        master = await send(write!, key);
        key = undefined;
        return;
      } catch (error) {
        const current = error instanceof EventMutationError && error.current?.id === master.id ? error.current : undefined;
        if (!current && isUnanswered(error)) throw error;
        key = undefined;
        // Saved here, and only its delivery to a provider is not confirmed.
        const committed = error instanceof EventMutationError && error.localCommitted && error.code !== "event-mutation-no-longer-active";
        if (committed && !current?.deletedAt) {
          master = current ?? master;
          return;
        }
        if (!current || current.deletedAt) throw error;
        const known = current.recurrence === rule || current.recurrence === whole;
        master = current;
        // An earlier attempt was saved although its answer was lost.
        if (current.recurrence === recurrence) return;
        if (!known || rebases === MAX_REBASES) throw error;
      }
    }
  }

  return {
    get master() {
      return master;
    },
    rule,
    whole,
    /**
     * Take the part out of the series. Safe to repeat. While the return of a
     * refused part is unfinished, the part stays refused: a new cut would only
     * be taken back again.
     */
    async cut() {
      if (state === "cut") return;
      if (state === "mending") throw new EventMutationError(refusal, false);
      try {
        await setRule(rule);
        state = "cut";
      } catch (error) {
        if (isUnanswered(error)) unsure = true;
        else if (unsure) state = "cut";
        throw error;
      }
    },
    /**
     * Put the part back after it was refused. Says what the series is now;
     * rejects when the server did not answer, and is then safe to repeat.
     */
    async mend(reason: string): Promise<"cut" | "never cut" | "whole"> {
      if (state === "whole") return "never cut";
      state = "mending";
      refusal = reason;
      try {
        await setRule(whole);
        state = "whole";
        unsure = false;
        return "whole";
      } catch (error) {
        if (isUnanswered(error)) throw error;
        state = "cut";
        return "cut";
      }
    },
  };
}

/** The write that gives a series back what `before` had. */
export function restoredSeries(saved: Event, before: Event): EventWriteRequest {
  return withSeriesEditIntent({ creates: [], updates: [editedEvent(saved, before)] }).updates[0]!;
}

/** A refused part, with what became of the series. */
export async function refusedPart(split: SeriesSplit, reason: string) {
  const series = await split.mend(reason);
  if (series === "never cut") return reason;
  return series === "whole"
    ? `${reason} The series is as it was.`
    : `${reason} The series no longer has it and could not be put back.`;
}
