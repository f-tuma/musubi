import { nativeRadii } from "@musubi/design-system";
import type { EventPigment } from "@/lib/eventPigment";
import { counted } from "@musubi/calendar/text";
import { WaitingMark } from "@/components/WaitingMark";
import { TaskStatusIcon } from "@/components/tasks/TaskStatusIcon";
import { isCalendarTask } from "@musubi/calendar";
import { Event } from "@musubi/types";
import { colors, fonts } from "@/constants/theme";
import { Tap } from "@/components/ui/Tap";
import { memo, useCallback, useMemo, useState } from "react";
import { Text, useWindowDimensions, View } from "react-native";
import InfinitePager from "react-native-infinite-pager";
import {
  addMonths,
  bucketEventsByDay as bucketByDay,
  dayKey,
  getAllDaySpans as allDaySpans,
  getMonthGridWeeks as monthGrid,
  isSameDay,
} from "@musubi/calendar/layout";
import {
  DOW_H, Rect,
} from "./layout";
import { useCurrentDay } from "@/hooks/useCurrentDay";

const MONTH_LANES = 2;     // at most this many spanning all-day lanes per week row

/** Heights that hold their text at the phone's text size. */
function textHeights(fontScale: number) {
  const scale = Math.max(1, fontScale);
  const circle = Math.round(10 + 12 * scale);
  return {
    bar: Math.round(16 * scale),        // lane height of a spanning bar
    circle,                             // around the day number
    dayNum: circle + 5,                 // day-number area at the top of a cell
    dow: Math.max(DOW_H, Math.round(14 * scale)),
    overflow: Math.round(12 * scale),   // the "+N" line at the bottom of a cell
  };
}

type Props = {
  base: Date;                       // month shown at page index 0
  events: Event[];                  // expanded + visibility-filtered, sorted by start
  weekStartsOn: 0 | 1;
  eventPigmentOf: (e: Event) => EventPigment;
  onDayPress: (date: Date, rect: Rect) => void;   // rect relative to this view — feeds the day zoom
  onPageChange: (monthStart: Date) => void;
};

export const MonthView = memo(function MonthView({ base, events, weekStartsOn, eventPigmentOf, onDayPress, onPageChange }: Props) {
  const [size, setSize] = useState({ w: 0, h: 0 });
  const byDay = useMemo(() => bucketByDay(events), [events]);
  const today = useCurrentDay();
  const { fontScale } = useWindowDimensions();
  const heights = useMemo(() => textHeights(fontScale), [fontScale]);

  const dowLabels = useMemo(() => {
    const names = ["S", "M", "T", "W", "T", "F", "S"];
    return Array.from({ length: 7 }, (_, i) => names[(i + weekStartsOn) % 7]);
  }, [weekStartsOn]);

  const cellW = size.w / 7;
  const cellH = (size.h - heights.dow) / 6;
  // Event rows per cell FIT to the real cell height (device-dependent) instead
  // of a fixed count — tall screens show 4-5 rows, small ones fall back to fewer.
  const rowsPerCell = Math.max(0, Math.floor((cellH - heights.dayNum - heights.overflow) / heights.bar));
  const visibleLanes = Math.min(MONTH_LANES, rowsPerCell);
  // No room for the "+N" line: it goes beside the day number.
  const compact = cellH < heights.dayNum + heights.overflow;

  const renderPage = useCallback(({ index }: { index: number }) => {
    const month = addMonths(base, index);
    const grid = monthGrid(month, weekStartsOn);
    return (
      <View style={{ flex: 1 }}>
        <View style={{ height: heights.dow, flexDirection: "row", alignItems: "center" }}>
          {dowLabels.map((l, i) => (
            <Text key={i} style={{ flex: 1, textAlign: "center", fontFamily: fonts.sans, fontSize: 11, color: colors.textSecondary }}>
              {l}
            </Text>
          ))}
        </View>
        {grid.map((week, r) => {
          // all-day events run as continuous bars across the row; timed events
          // stay as per-cell chips below them
          const spans = allDaySpans(events, week);
          const bars = spans.filter(sp => sp.lane < visibleLanes);
          // Chips shift down PER DAY, by the lanes actually covering that day —
          // a row-wide count stole chip rows from days no bar passes over.
          // (Highest covering lane wins: a day under only a lane-1 bar still
          // offsets past lane 0, because bars sit at fixed lane positions.)
          const lanesOn = (col: number) =>
            Math.max(0, ...bars.filter(sp => sp.startCol <= col && col <= sp.endCol).map(sp => sp.lane + 1));
          const hiddenOn = (col: number) =>
            spans.filter(sp => sp.lane >= visibleLanes && sp.startCol <= col && col <= sp.endCol).length;
          return (
            <View key={r} style={{ flex: 1, flexDirection: "row" }}>
              {week.map((day, c) => {
                const inMonth = day.getMonth() === month.getMonth();
                const isToday = isSameDay(day, today);
                const dayLanes = lanesOn(c);
                const chipRows = rowsPerCell - dayLanes;
                const dayEvents = byDay.get(dayKey(day)) ?? [];
                const timed = dayEvents.filter(e => !e.isAllDay);
                const overflow = Math.max(0, timed.length - chipRows) + hiddenOn(c);
                const dateLabel = day.toLocaleDateString("en-UK", {
                  weekday: "long", day: "numeric", month: "long", year: "numeric",
                });
                return (
                  <Tap
                    key={c}
                    scaleTo={0.96}
                    onPress={() => onDayPress(day, { x: c * cellW, y: heights.dow + r * cellH, w: cellW, h: cellH })}
                    accessibilityLabel={`${dateLabel}, ${counted(dayEvents.length, "event")}`}
                    accessibilityHint="Opens the day view"
                    style={{
                      flex: 1, paddingTop: 3, paddingHorizontal: 2,
                      borderTopWidth: 1, borderColor: colors.borderSubtle,
                      borderRightWidth: c < 6 ? 1 : 0,
                      opacity: inMonth ? 1 : 0.35,
                    }}
                  >
                    <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "center" }}>
                      <View style={{
                        alignSelf: "center", width: heights.circle, height: heights.circle,
                        alignItems: "center", justifyContent: "center", marginBottom: 2,
                      }}>
                        {isToday ? (
                          <View pointerEvents="none" style={{
                            position: "absolute", inset: 0, borderRadius: heights.circle / 2,
                            borderWidth: 2, borderColor: colors.nowLine,
                          }} />
                        ) : null}
                        <Text style={{
                          fontFamily: fonts.sans, fontSize: 12,
                          color: colors.textPrimary,
                        }}>
                          {day.getDate()}
                        </Text>
                      </View>
                      {compact && overflow > 0 && (
                        <Text style={{ fontFamily: fonts.sans, fontSize: 11, color: colors.textSecondary, paddingLeft: 3 }}>+{overflow}</Text>
                      )}
                    </View>
                    {dayLanes > 0 && <View style={{ height: dayLanes * heights.bar }} />}
                    {timed.slice(0, Math.max(chipRows, 0)).map((e, i) => (
                      <View key={e.id + i} style={{
                        backgroundColor: eventPigmentOf(e).color, borderRadius: nativeRadii.weekBar,
                        paddingHorizontal: 3, height: heights.bar - 2, justifyContent: "center", marginBottom: 2,
                      }}>
                        <Text numberOfLines={1} style={{ fontFamily: fonts.sans, fontSize: 11, color: eventPigmentOf(e).ink }}>
                          <WaitingMark color={eventPigmentOf(e).ink} item={e} size={9} />
                          {isCalendarTask(e) ? <><TaskStatusIcon status={e.calendarTask.status} size={10} color={eventPigmentOf(e).ink} />{" "}<Text style={{ textDecorationLine: e.calendarTask.status === "completed" ? "line-through" : "none" }}>{e.title}</Text></> : e.title}
                        </Text>
                      </View>
                    ))}
                    {!compact && overflow > 0 && (
                      <Text style={{ fontFamily: fonts.sans, fontSize: 11, color: colors.textSecondary, paddingLeft: 3 }}>
                        +{overflow}
                      </Text>
                    )}
                  </Tap>
                );
              })}
              {/* spanning bars — purely visual, taps fall through to the day cells */}
              <View pointerEvents="none" style={{ position: "absolute", left: 0, right: 0, top: 0, bottom: 0 }}>
                {bars.map(sp => (
                  <View key={sp.event.id} style={{
                    position: "absolute",
                    // match the chips' horizontal inset (cell paddingHorizontal 2)
                    // so a single-day bar is exactly as wide as a chip below it
                    left: sp.startCol * cellW + 2,
                    width: (sp.endCol - sp.startCol + 1) * cellW - 4,
                    top: heights.dayNum + sp.lane * heights.bar,
                    height: heights.bar - 2,
                    backgroundColor: eventPigmentOf(sp.event).color,
                    borderRadius: nativeRadii.weekBar, paddingHorizontal: 3, justifyContent: "center",
                  }}>
                    <Text numberOfLines={1} style={{ fontFamily: fonts.sans, fontSize: 11, color: eventPigmentOf(sp.event).ink }}>
                      <WaitingMark color={eventPigmentOf(sp.event).ink} item={sp.event} size={9} />
                      {isCalendarTask(sp.event) ? <><TaskStatusIcon status={sp.event.calendarTask.status} size={10} color={eventPigmentOf(sp.event).ink} />{" "}<Text style={{ textDecorationLine: sp.event.calendarTask.status === "completed" ? "line-through" : "none" }}>{sp.event.title}</Text></> : sp.event.title}
                    </Text>
                  </View>
                ))}
              </View>
            </View>
          );
        })}
      </View>
    );
  }, [base, events, byDay, weekStartsOn, dowLabels, cellW, cellH, heights, rowsPerCell, visibleLanes, compact, eventPigmentOf, onDayPress, today]);

  return (
    <View style={{ flex: 1 }} onLayout={e => setSize({ w: e.nativeEvent.layout.width, h: e.nativeEvent.layout.height })}>
      {size.w > 0 && (
        <InfinitePager
          renderPage={renderPage}
          onPageChange={p => onPageChange(addMonths(base, p))}
          style={{ flex: 1 }}
          pageWrapperStyle={{ flex: 1 }}
        />
      )}
    </View>
  );
});
