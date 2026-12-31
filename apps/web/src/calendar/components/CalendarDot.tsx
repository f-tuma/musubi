import { calendarPigment } from "@musubi/design-system";
import type { CSSProperties, ComponentProps } from "react";
import { cn } from "~/lib/utils";

type CalendarDotProps = Omit<ComponentProps<"span">, "children" | "color" | "style"> & {
  color: string;
};

/**
 * The colour that ties a calendar to its events.
 *
 * Decorative on purpose: every place it appears already names the calendar in
 * text beside it, so announcing the colour would only repeat that.
 */
export function CalendarDot({ className, color, ...props }: CalendarDotProps) {
  return (
    <span
      aria-hidden="true"
      className={cn("inline-block size-2.5 flex-none rounded-full bg-pigment", className)}
      style={{ "--pigment": calendarPigment(color).color } as CSSProperties}
      {...props}
    />
  );
}
