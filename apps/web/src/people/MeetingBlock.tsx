import { CALENDAR_SHAPE_BOX, calendarPigment, calendarShapePaths } from "@musubi/design-system";
import { meetingLook, type Meeting, type PlanCalendar } from "@musubi/people";
import type { PeopleSpace } from "@musubi/people/react";
import type { CSSProperties } from "react";
import { cn } from "~/lib/utils";

/** The shades of a calendar, read by the `pigment` classes. */
function shadesOf(color: string): CSSProperties {
  const name = `--calendar-${calendarPigment(color).name}`;
  return {
    "--pigment": `var(${name})`,
    "--pigment-ink": `var(${name}-ink)`,
    "--pigment-top": `var(${name}-top)`,
    "--pigment-bottom": `var(${name}-bottom)`,
    "--pigment-past": `var(${name}-past)`,
    "--pigment-past-ink": `var(${name}-past-ink)`,
  } as CSSProperties;
}

function Shape({ calendar, className, style }: { calendar: PlanCalendar; className?: string; style?: CSSProperties }) {
  return (
    <svg aria-hidden="true" className={cn("size-3", className)} style={style} viewBox={`0 0 ${CALENDAR_SHAPE_BOX} ${CALENDAR_SHAPE_BOX}`}>
      <path d={calendarShapePaths[calendar.shape]} fill="currentColor" />
    </svg>
  );
}

/** The shape and colour of a calendar beside its name. */
export function CalendarMark({ calendar }: { calendar: PlanCalendar }) {
  return <Shape calendar={calendar} className="flex-none text-pigment" style={shadesOf(calendar.color)} />;
}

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
  const names = [calendar, ...others].flatMap(item => (item ? [item.name] : []));
  return (
    <button
      className={cn(
        "flex w-full min-w-0 cursor-pointer items-center gap-3 rounded-block border border-transparent bg-pigment px-3.5 py-2 text-left text-pigment-ink focus-inset",
        gradient && "bg-linear-to-b from-pigment-top to-pigment-bottom",
        isPast && "bg-pigment-past text-pigment-past-ink",
        look === "maybe" && "border-dashed border-current",
        look === "invitation" && "border-dashed border-current bg-panel text-foreground",
      )}
      style={shadesOf(calendar?.color ?? "")}
      type="button"
      onClick={() => onOpen(meeting.id)}
      {...props}
    >
      <span className="grid min-w-0 flex-1 gap-0.5">
        <span className="truncate text-14 font-semibold">{words.title(meeting)}</span>
        <span className="truncate text-13">{withLeft ? words.whenLeft(meeting, now) : words.when(meeting, now)}</span>
      </span>
      <span className="flex flex-none items-center gap-1">
        {calendar ? <Shape calendar={calendar} className="opacity-80" /> : null}
        {others.map(other => (
          <span className="grid size-5 place-items-center rounded-bar bg-calendar-pad" key={other.id} style={shadesOf(other.color)}>
            <Shape calendar={other} className="text-pigment" />
          </span>
        ))}
        <span className="sr-only">{space.words.format.list(names)}</span>
      </span>
    </button>
  );
}
