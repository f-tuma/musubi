import { CALENDAR_SHAPE_BOX, calendarPigment, calendarShapePaths } from "@musubi/design-system";
import type { CalendarShape as ShapeName } from "@musubi/types";
import type { CSSProperties } from "react";
import { cn } from "~/lib/utils";

/** In an event block. Elsewhere `className` sets the size. */
const BLOCK_SIZE = 11;

/**
 * The sign of a calendar: its shape in its colour, never with an outline.
 *
 * Decorative on purpose: the calendar's name stands beside it or in the label
 * of what it belongs to, so announcing the shape would only repeat that.
 */
export function CalendarShape({ className, color, off = false, shape }: {
  /** Size and placement; 11 px without it. */
  className?: string;
  /** The stored colour. Left out, the shape takes the colour of the text around it. */
  color?: string;
  /** A calendar that is turned off keeps its shape and loses its colour. */
  off?: boolean;
  shape: ShapeName;
}) {
  return (
    <svg
      aria-hidden="true"
      className={cn(
        "flex-none",
        off ? "fill-calendar-off" : color === undefined ? "fill-current" : "fill-pigment",
        className,
      )}
      data-calendar-shape={shape}
      height={BLOCK_SIZE}
      style={color === undefined ? undefined : ({ "--pigment": calendarPigment(color).color } as CSSProperties)}
      width={BLOCK_SIZE}
      viewBox={`0 0 ${CALENDAR_SHAPE_BOX} ${CALENDAR_SHAPE_BOX}`}
    >
      <path d={calendarShapePaths[shape]} />
    </svg>
  );
}
