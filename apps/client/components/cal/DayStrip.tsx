import { dayStripMarks, type DayNumber } from "@musubi/calendar/view";
import { nativeRadii, typeSizes } from "@musubi/design-system";
import { memo, useMemo } from "react";
import { Pressable, Text, View } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import { runOnJS } from "react-native-reanimated";
import { colors, fonts } from "@/constants/theme";
import { CalendarShapeMark, STRIP_SHAPE } from "./CalendarShapeMark";
import { weekOf } from "./dates";
import { daysOf, drawnOn, today, type CalendarItems } from "./items";
import { useCalendarText } from "./text";
import type { Viewer } from "./viewer";

const SWIPE = 40;

/** The week around the shown day: which day is full, before it is opened. A swipe shows another week. */
export const DayStrip = memo(function DayStrip({ day, items, now, onDay, viewer, weekStartsOn }: {
  day: DayNumber; items: CalendarItems; now: number; onDay: (day: DayNumber) => void; viewer: Viewer; weekStartsOn: 0 | 1;
}) {
  const text = useCalendarText();
  const first = weekOf(day, weekStartsOn), current = today(now);
  const marks = useMemo(() => {
    const { allDay, timed } = drawnOn(items, viewer, first, 7, now);
    const drawn = [...allDay, ...timed].map((item) => item.drawn);
    return Array.from({ length: 7 }, (_, index) => {
      const on = drawn.filter(({ event }) => {
        const range = daysOf(event, viewer.timeZone);
        return range.startDay <= first + index && first + index < range.endDay;
      });
      return { count: on.length, ...dayStripMarks(on.map(({ block }) => block), viewer.calendars.order) };
    });
  }, [items, viewer, first, now]);

  const swipe = useMemo(() => Gesture.Pan().activeOffsetX([-16, 16]).failOffsetY([-16, 16]).onEnd((event) => {
    if (Math.abs(event.translationX) > SWIPE) runOnJS(onDay)(day + (event.translationX < 0 ? 7 : -7));
  }), [day, onDay]);

  return (
    <GestureDetector gesture={swipe}>
      <View style={{ flexDirection: "row", paddingBottom: 12, paddingHorizontal: 12 }}>
        {marks.map(({ calendarIDs, count, plus }, index) => {
          const number = first + index, selected = number === day, isToday = number === current;
          const ink = selected ? colors.controlOnFill : colors.textPrimary;
          const label = text.t("day.events", { count, day: text.day(number, { day: "numeric", month: "long", weekday: "long" }) });
          return (
            <Pressable
              accessibilityHint={text.t("day.open")}
              accessibilityLabel={isToday ? `${label}, ${text.t("state.today")}` : label}
              accessibilityRole="button"
              accessibilityState={{ selected }}
              key={number}
              onPress={() => onDay(number)}
              style={{
                alignItems: "center", backgroundColor: selected ? colors.controlFill : undefined, borderRadius: nativeRadii.block,
                flex: 1, gap: 2, minHeight: 80, paddingVertical: 7,
              }}
            >
              <Text maxFontSizeMultiplier={1.6} numberOfLines={1} style={{ color: selected ? colors.controlOnFill : colors.textSecondary, fontFamily: fonts.sans, fontSize: typeSizes[13] }}>
                {text.day(number, { weekday: "short" })}
              </Text>
              <View style={{
                alignItems: "center", borderColor: isToday && !selected ? colors.nowLine : "transparent", borderRadius: nativeRadii.pill, borderWidth: 2.5,
                height: 30, justifyContent: "center", minWidth: 30,
              }}>
                <Text maxFontSizeMultiplier={1.2} style={{ color: ink, fontFamily: fonts.sansSemibold, fontSize: typeSizes[20], fontVariant: ["tabular-nums"], includeFontPadding: false }}>
                  {text.day(number, { day: "numeric" }).replace(/\D/g, "")}
                </Text>
              </View>
              <View style={{ alignItems: "center", flexDirection: "row", gap: 2, height: 14 }}>
                {calendarIDs.map((id) => {
                  const sign = viewer.sign(id);
                  return sign && <CalendarShapeMark color={sign.tones.flat} key={id} shape={sign.shape} size={STRIP_SHAPE} />;
                })}
                {plus && <Text maxFontSizeMultiplier={1} style={{ color: ink, fontFamily: fonts.sansSemibold, fontSize: typeSizes[12], includeFontPadding: false, lineHeight: 14 }}>+</Text>}
              </View>
            </Pressable>
          );
        })}
      </View>
    </GestureDetector>
  );
});
