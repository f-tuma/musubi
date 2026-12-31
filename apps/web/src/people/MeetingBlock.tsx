import { meetingLook, type Meeting } from "@musubi/people";
import type { PeopleSpace } from "@musubi/people/react";
import type { CSSProperties } from "react";
import { pigmentInTime } from "~/calendar/calendar-looks";
import { CalendarShape } from "~/calendar/components/CalendarShape";
import { cn } from "~/lib/utils";

type MeetingBlockProps = {
  meeting: Meeting;
  space: Pick<PeopleSpace, "state" | "words" | "now" | "timeZone">;
  /** The time on the card also says how long until then. */
  withLeft?: boolean;
  onOpen: (meetingID: string) => void;
};

/** An event the way the calendar draws it: what is ahead has the soft gradient, the past is flat. */
export function MeetingBlock({ meeting, space, withLeft = false, onOpen, ...props }: MeetingBlockProps & { "data-active"?: boolean; onFocus?: () => void }) {
  const { state, words, now, timeZone } = space;
  const { calendar, others, look, isPast, gradient } = meetingLook(meeting, state.calendars, now, timeZone);
  const pigment = calendar && pigmentInTime(calendar.color);
  const names = [calendar, ...others].flatMap(item => (item ? [item.name] : []));
  return (
    <button
      className={cn(
        "flex w-full min-w-0 cursor-pointer items-center gap-3 rounded-block border border-transparent bg-pigment px-3.5 py-2 text-left text-pigment-ink focus-inset",
        gradient && "bg-linear-to-b from-pigment-top to-pigment-bottom",
        isPast && "bg-pigment-past text-pigment-past-ink",
        look === "maybe" && "border-dashed border-pigment-ink",
        look === "invitation" && "border-dashed border-pigment-ink bg-panel text-pigment-ink dark:border-pigment dark:text-pigment",
      )}
      style={{
        "--pigment": pigment?.flat,
        "--pigment-top": pigment?.top,
        "--pigment-bottom": pigment?.bottom,
        "--pigment-past": pigment?.past,
        "--pigment-ink": pigment?.ink,
        "--pigment-past-ink": pigment?.pastInk,
      } as CSSProperties}
      type="button"
      onClick={() => onOpen(meeting.id)}
      {...props}
    >
      <span className="grid min-w-0 flex-1 gap-0.5">
        <span className="truncate text-14 font-semibold">{words.title(meeting)}</span>
        <span className="truncate text-13">{withLeft ? words.whenLeft(meeting, now) : words.when(meeting, now)}</span>
      </span>
      <span className="flex flex-none items-center gap-1">
        {calendar ? <CalendarShape className="opacity-80" shape={calendar.shape} /> : null}
        {others.length > 0 ? (
          <span className="flex h-4 items-center gap-1 rounded-bar bg-calendar-pad px-0.5">
            {others.map(other => <CalendarShape color={other.color} key={other.id} shape={other.shape} />)}
          </span>
        ) : null}
        <span className="sr-only">{space.words.format.list(names)}</span>
      </span>
    </button>
  );
}
