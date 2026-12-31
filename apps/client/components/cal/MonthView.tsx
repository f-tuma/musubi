import { packDayBars, type DayNumber } from "@musubi/calendar/view";
import { nativeRadii, typeSizes } from "@musubi/design-system";
import { memo, useMemo, useState } from "react";
import { Pressable, Text, useWindowDimensions, View } from "react-native";
import { colors, fonts } from "@/constants/theme";
import { CalendarShapeMark, STRIP_SHAPE } from "./CalendarShapeMark";
import { dateAt, dayOf, weekOf } from "./dates";
import { EventBlock } from "./EventBlock";
import { drawnOn, today, type CalendarItems, type DayItem } from "./items";
import { useCalendarText } from "./text";
import type { Viewer } from "./viewer";

const GAP = 3, ROW_GAP = 2, PAD = 6;

export type MonthPageProps = {
  bottomInset: number;
  /** Any day of the shown month. */
  day: DayNumber;
  items: CalendarItems;
  now: number;
  onDay: (day: DayNumber) => void;
  viewer: Viewer;
  weekStartsOn: 0 | 1;
  width: number;
};

/** A month to see which days are full. Every cell opens its day. */
export const MonthPage = memo(function MonthPage({ bottomInset, day, items, now, onDay, viewer, weekStartsOn, width }: MonthPageProps) {
  const text = useCalendarText();
  const [height, setHeight] = useState(0);
  const month = dateAt(day), first = dayOf(new Date(month.getFullYear(), month.getMonth(), 1));
  const last = dayOf(new Date(month.getFullYear(), month.getMonth() + 1, 0));
  const start = weekOf(first, weekStartsOn), weeks = Math.ceil((last + 1 - start) / 7);

  const all = useMemo((): DayItem[] => {
    const { allDay, tasks, timed } = drawnOn(items, viewer, start, weeks * 7, now);
    return [...allDay, ...[...timed, ...tasks].map(({ calendarIndex, drawn, end, id, start }) => ({
      calendarIndex, drawn, endDay: Math.max(dayOf(new Date(end - 1)), dayOf(new Date(start))) + 1, id, isTask: drawn.task !== null, startDay: dayOf(new Date(start)), startsAt: start,
    }))];
  }, [items, viewer, start, weeks, now]);

  const column = (width - 2 * PAD + GAP) / 7;
  return (
    <View style={{ flex: 1, paddingBottom: bottomInset + PAD, paddingHorizontal: PAD }}>
      <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={{ flexDirection: "row", paddingBottom: 6, paddingTop: 10 }}>
        {Array.from({ length: 7 }, (_, index) => (
          <Text key={index} maxFontSizeMultiplier={1.6} numberOfLines={1} style={{ color: colors.textSecondary, fontFamily: fonts.sans, fontSize: typeSizes[13], textAlign: "center", width: column }}>
            {text.day(start + index, { weekday: "short" })}
          </Text>
        ))}
      </View>
      <View onLayout={(event) => setHeight(event.nativeEvent.layout.height)} style={{ flex: 1, gap: GAP }}>
        {height > 0 && Array.from({ length: weeks }, (_, week) => (
          <Week
            all={all} column={column} first={first} height={(height - GAP * (weeks - 1)) / weeks} key={start + week * 7} last={last}
            now={now} onDay={onDay} start={start + week * 7} viewer={viewer}
          />
        ))}
      </View>
    </View>
  );
});

function Week({ all, column, first, height, last, now, onDay, start, viewer }: {
  all: readonly DayItem[]; column: number; first: DayNumber; height: number; last: DayNumber; now: number; onDay: (day: DayNumber) => void; start: DayNumber; viewer: Viewer;
}) {
  const text = useCalendarText();
  const { fontScale } = useWindowDimensions();
  const current = today(now), row = Math.round(17 * fontScale), top = Math.round(12 + 14 * Math.min(fontScale, 1.4));
  const rows = Math.max(1, Math.floor((height - top - 2) / (row + ROW_GAP)));
  const { bars, hidden } = useMemo(() => packDayBars(all, { days: 7, startDay: start, today: current }, { more: "last-row", rows }), [all, start, current, rows]);
  const yOf = (index: number) => top + index * (row + ROW_GAP);
  return (
    <View style={{ height }}>
      {hidden.map((_, index) => {
        const day = start + index, isOutside = day < first || day > last;
        const count = all.filter((item) => item.startDay <= day && day < item.endDay).length;
        const label = text.t("day.events", { count, day: text.day(day, { day: "numeric", month: "long", weekday: "long" }) });
        return (
          <Pressable
            accessibilityHint={text.t("day.open")} accessibilityLabel={day === current ? `${label}, ${text.t("state.today")}` : label} accessibilityRole="button"
            key={day} onPress={() => onDay(day)}
            style={({ pressed }) => ({
              alignItems: "center", backgroundColor: day === current || pressed ? colors.surfaceToday : colors.surfaceQuiet, borderRadius: nativeRadii.weekBlock,
              height, left: index * column, position: "absolute", top: 0, width: column - GAP,
            })}
          >
            <View style={{
              alignItems: "center", borderColor: day === current ? colors.nowLine : "transparent", borderRadius: nativeRadii.pill, borderWidth: 2,
              height: top - 2, justifyContent: "center", marginTop: 1, minWidth: top - 2,
            }}>
              <Text maxFontSizeMultiplier={1.4} style={{ color: isOutside ? colors.textSecondary : colors.textPrimary, fontFamily: isOutside ? fonts.sans : fonts.sansSemibold, fontSize: typeSizes[13], fontVariant: ["tabular-nums"], includeFontPadding: false }}>
                {text.day(day, { day: "numeric" }).replace(/\D/g, "")}
              </Text>
            </View>
          </Pressable>
        );
      })}
      {/* The cell under them says what is in the day and opens it. */}
      <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" pointerEvents="none" style={{ height, left: 0, position: "absolute", right: 0, top: 0 }}>
        {bars.map(({ continuesAfter, continuesBefore, endCol, item, pastCols, row: index, startCol }) => {
          const left = startCol * column + (continuesBefore ? -PAD : 2), right = endCol * column - GAP + (continuesAfter ? PAD + GAP : -2);
          return (
            <EventBlock
              day={start} drawn={item.drawn} height={row} key={item.id} layout="month" now={now}
              over={item.startsAt === undefined && !item.isTask ? pastCols / (endCol - startCol) : undefined} straight={{ left: continuesBefore, right: continuesAfter }}
              style={{ height: row, left, position: "absolute", top: yOf(index), width: right - left }} viewer={viewer} width={right - left}
            />
          );
        })}
        {hidden.map((items, index) => items.length > 0 && (
          <More items={items} key={index} style={{ height: row, left: index * column, position: "absolute", top: yOf(rows - 1), width: column - GAP }} viewer={viewer} width={column} />
        ))}
      </View>
    </View>
  );
}

function More({ items, style, viewer, width }: { items: readonly DayItem[]; style: object; viewer: Viewer; width: number }) {
  const { t } = useCalendarText();
  const { fontScale } = useWindowDimensions();
  const calendars = [...new Set(items.flatMap(({ drawn: { block } }) => (block?.kind === "event" ? [block.calendarID] : [])))];
  const room = Math.max(0, Math.floor((width - 24 * fontScale) / (STRIP_SHAPE + 2)));
  return (
    <View style={[style, { alignItems: "center", flexDirection: "row", gap: 2, justifyContent: "center" }]}>
      {calendars.slice(0, Math.min(room, 2)).map((id) => {
        const sign = viewer.sign(id);
        return sign && <CalendarShapeMark color={sign.tones.flat} key={id} shape={sign.shape} size={STRIP_SHAPE} />;
      })}
      <Text style={{ color: colors.textSecondary, fontFamily: fonts.sansSemibold, fontSize: typeSizes[11], fontVariant: ["tabular-nums"], includeFontPadding: false }}>{t("plus", { count: items.length })}</Text>
    </View>
  );
}
