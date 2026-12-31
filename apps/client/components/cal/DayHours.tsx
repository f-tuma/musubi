import type { DayNumber } from "@musubi/calendar/view";
import { nativeRadii, typeSizes } from "@musubi/design-system";
import { useMemo } from "react";
import { Text, useWindowDimensions, View } from "react-native";
import Animated, { useAnimatedStyle, type SharedValue } from "react-native-reanimated";
import { colors, fonts } from "@/constants/theme";
import { DayColumn, heightOf, Hours, type HourPlace } from "./HourGrid";
import { drawnOn, type CalendarItems } from "./items";
import { HOUR_H } from "./layout";
import { useCalendarText } from "./text";
import type { Viewer } from "./viewer";

/** The place at the top that makes an event last the whole day. */
export const ALL_DAY_DROP = 48;

export const dayHours = (day: DayNumber, gutter: number, width: number, fontScale: number): HourPlace =>
  ({ columnWidth: width, days: [day], gap: 0, gutter, hour: HOUR_H * Math.min(fontScale, 1.5), hours: { from: 0, to: 24 }, top: 0 });

/** The real hours of a day, over its run while an event is held. */
export function DayHours({ heldID, isAllDay, items, now, offset, place, viewer }: {
  heldID: string; isAllDay: boolean; items: CalendarItems; now: number; offset: SharedValue<number>; place: HourPlace; viewer: Viewer;
}) {
  const text = useCalendarText();
  const { width } = useWindowDimensions();
  const [day] = place.days;
  const { tasks, timed } = useMemo(() => drawnOn(items, viewer, day, 1, now), [items, viewer, day, now]);
  const move = useAnimatedStyle(() => ({ transform: [{ translateY: -offset.get() }] }));
  return (
    <View pointerEvents="none" style={{ backgroundColor: colors.surfacePanel, bottom: 0, left: 0, overflow: "hidden", position: "absolute", top: 0, width, zIndex: 10 }}>
      <Animated.View style={[{ height: heightOf(place), left: 0, position: "absolute", right: 0, top: 0 }, move]}>
        <Hours now={now} place={place} />
        <DayColumn canMove={() => false} column={0} heldID={heldID} items={[...timed, ...tasks]} now={now} place={place} scrolled={() => 0} single viewer={viewer} />
      </Animated.View>
      <View style={{ backgroundColor: colors.surfacePanel, height: ALL_DAY_DROP + 8, paddingHorizontal: 16, paddingTop: 8 }}>
        <View style={{ alignItems: "center", backgroundColor: isAllDay ? colors.controlFill : colors.surfaceQuiet, borderRadius: nativeRadii.free, flex: 1, justifyContent: "center" }}>
          <Text style={{ color: isAllDay ? colors.controlOnFill : colors.textPrimary, fontFamily: fonts.sansSemibold, fontSize: typeSizes[15] }}>{text.t("allDay")}</Text>
        </View>
      </View>
    </View>
  );
}
