import { CALENDAR_SHAPE_BOX, calendarShapePaths } from "@musubi/design-system";
import type { CalendarShape } from "@musubi/types";
import { memo } from "react";
import Svg, { Path } from "react-native-svg";

/** In an event block. */
export const BLOCK_SHAPE = 11;
/** Under a day of the strip. */
export const STRIP_SHAPE = 10;

/**
 * The sign of a calendar, never with an outline. It is hidden from screen
 * readers: the calendar's name is in the label of what the shape belongs to.
 */
export const CalendarShapeMark = memo(function CalendarShapeMark({ color, opacity, shape, size = BLOCK_SHAPE }: {
  color: string;
  opacity?: number;
  shape: CalendarShape;
  size?: number;
}) {
  return (
    <Svg
      accessibilityElementsHidden
      height={size}
      importantForAccessibility="no-hide-descendants"
      pointerEvents="none"
      viewBox={`0 0 ${CALENDAR_SHAPE_BOX} ${CALENDAR_SHAPE_BOX}`}
      width={size}
    >
      <Path d={calendarShapePaths[shape]} fill={color} fillOpacity={opacity} />
    </Svg>
  );
});
