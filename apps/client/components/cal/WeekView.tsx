import { ALL_DAY_FOLD, openHours, packDayBars, type DayNumber } from "@musubi/calendar/view";
import { nativeRadii, typeSizes } from "@musubi/design-system";
import type { Event } from "@musubi/types";
import { memo, useEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import { Pressable, RefreshControl, Text, useWindowDimensions, View } from "react-native";
import { ScrollView } from "react-native-gesture-handler";
import { colors, fonts } from "@/constants/theme";
import { DragGhost, HoldToMove, KEEP_HEIGHT, snapMinutes, useDrag, type DropTarget } from "./drag";
import { DraftGhost, useDrawDraft } from "./DraftGhost";
import { clockMinutes } from "./dates";
import { EventBlock } from "./EventBlock";
import { DayColumn, heightOf, Hours, isWide, leftOf, minutesOf, yOf, type HourPlace } from "./HourGrid";
import { cutTo, drawnOn, today, type CalendarItems, type DayItem } from "./items";
import type { Draft } from "./layout";
import { useCalendarText } from "./text";
import type { Viewer } from "./viewer";

const HOUR = 42, FOLDED = 24, BAR_GAP = 2;

/** From this text size a name does not fit into a seventh of the screen. */
const LARGE_TEXT = 1.3;
export const weekLength = (fontScale: number) => (fontScale >= LARGE_TEXT ? 3 : 7);

export type WeekPageProps = {
  bottomInset: number;
  canMove: (event: Event) => boolean;
  days: number;
  draft: Draft | null;
  first: DayNumber;
  isActive: boolean;
  items: CalendarItems;
  jumpKey: number;
  now: number;
  onCheck: (event: Event) => void;
  onDay: (day: DayNumber) => void;
  onDraft: (draft: Draft) => void;
  onMove: (event: Event, target: NonNullable<DropTarget>) => void;
  onOpen: (event: Event) => void;
  onRefresh?: () => void;
  refreshing: boolean;
  /** Where the person left the hours; null before they scroll. */
  scrollMinutes: MutableRefObject<number | null>;
  viewer: Viewer;
  width: number;
};

/** Days beside each other with time running down, to see which one is full. */
export const WeekPage = memo(function WeekPage(props: WeekPageProps) {
  const { bottomInset, canMove, days, draft, first, isActive, items, jumpKey, now, onDay, onDraft, onMove, onOpen, onRefresh, refreshing, scrollMinutes, viewer, width } = props;
  const text = useCalendarText();
  const { fontScale } = useWindowDimensions();
  const [isNightOpen, openNight] = useState(false);
  const current = today(now);

  const { allDay, timed } = useMemo(() => {
    const drawn = drawnOn(items, viewer, first, days, now);
    return { allDay: drawn.allDay, timed: [...drawn.timed, ...drawn.tasks] };
  }, [items, viewer, first, days, now]);

  const place = useMemo((): HourPlace => {
    const spans = draft ? [...timed, { end: draft.end.getTime(), start: draft.start.getTime() }] : timed;
    const hours = isNightOpen ? { from: 0, to: 24 } : openHours(spans, { days, startDay: first }, viewer.timeZone);
    const gutter = 21 * Math.min(fontScale, 1.6);
    return {
      columnWidth: (width - gutter) / days, days: Array.from({ length: days }, (_, index) => first + index), gap: days === 7 ? 2.5 : 3,
      gutter, hour: HOUR * fontScale, hours, top: hours.from > 0 ? FOLDED : 0,
    };
  }, [timed, draft, isNightOpen, days, first, viewer.timeZone, width, fontScale]);

  // An hour above the first event, so that the morning is not in the way.
  const firstMinutes = useMemo(() => {
    const starts = place.days.flatMap((day) => cutTo(timed, day).map(({ start }) => clockMinutes(new Date(start))));
    return Math.max(0, Math.min(...starts, starts.length ? Infinity : 9 * 60) - 60);
  }, [place.days, timed]);
  const scroll = useRef<ScrollView>(null), scrollY = useRef(0), height = useRef(0), top = useRef(0);
  const scrollTo = (minutes: number) => scroll.current?.scrollTo({ animated: false, y: Math.max(0, yOf(place, minutes)) });
  useEffect(() => { scrollTo(scrollMinutes.current ?? firstMinutes); }, [jumpKey, isActive]);
  // Opening the night keeps the hours on the screen where they are.
  const before = useRef(place);
  useEffect(() => {
    const shift = yOf(place, 0) - yOf(before.current, 0);
    before.current = place;
    if (shift) scroll.current?.scrollTo({ animated: false, y: Math.max(0, scrollY.current + shift) });
  }, [place]);

  const drag = useDrag({
    edges: () => ({ bottom: height.current - bottomInset - KEEP_HEIGHT, top: top.current }),
    onDrop: (held, to) => onMove(held.drawn.event, to),
    scrollBy: (distance) => {
      const y = Math.min(Math.max(scrollY.current + distance, 0), Math.max(0, heightOf(place) + place.top + bottomInset - (height.current - top.current)));
      if (y === 0 && distance < 0 && place.hours.from > 0) openNight(true);
      scroll.current?.scrollTo({ animated: false, y });
      scrollY.current = y;
    },
    target: ({ blockY, fingerX, fingerY, hasLeft }, held) => {
      const day = first + Math.min(Math.max(Math.floor((fingerX - place.gutter) / place.columnWidth), 0), days - 1);
      if (hasLeft && fingerY > height.current - bottomInset - KEEP_HEIGHT) return null;
      if (fingerY < top.current && (hasLeft || held.drawn.event.isAllDay)) return { day, minutes: null };
      return { day, minutes: snapMinutes(minutesOf(place, blockY - top.current + scrollY.current)) };
    },
  });
  const drawing = useDrawDraft({ onDraft, place });
  const { hand, x, y } = drag;
  const dragHand = useMemo(() => ({ hand, x, y }), [hand, x, y]);
  const scrolled = useMemo(() => () => scrollY.current - top.current, []);
  const bottom = heightOf(place) + place.top;

  return (
    <View onLayout={(event) => { height.current = event.nativeEvent.layout.height; }} style={{ flex: 1 }}>
      <View onLayout={(event) => { top.current = event.nativeEvent.layout.height; }} style={{ paddingBottom: 6 }}>
        <View style={{ flexDirection: "row", paddingLeft: place.gutter }}>
          {place.days.map((day) => (
            <Pressable
              accessibilityHint={text.t("day.open")}
              accessibilityLabel={`${text.day(day, { day: "numeric", month: "long", weekday: "long" })}${day === current ? `, ${text.t("state.today")}` : ""}`}
              accessibilityRole="button" key={day} onPress={() => onDay(day)}
              style={{ alignItems: "center", paddingBottom: 4, width: place.columnWidth }}
            >
              <Text maxFontSizeMultiplier={1.6} numberOfLines={1} style={{ color: colors.textSecondary, fontFamily: fonts.sans, fontSize: typeSizes[13] }}>{text.day(day, { weekday: "short" })}</Text>
              <View style={{ alignItems: "center", borderColor: day === current ? colors.nowLine : "transparent", borderRadius: nativeRadii.pill, borderWidth: 2.5, justifyContent: "center", minHeight: 32, minWidth: 32 }}>
                <Text maxFontSizeMultiplier={1.4} style={{ color: colors.textPrimary, fontFamily: fonts.sansSemibold, fontSize: typeSizes[18], fontVariant: ["tabular-nums"], includeFontPadding: false }}>
                  {text.day(day, { day: "numeric" }).replace(/\D/g, "")}
                </Text>
              </View>
            </Pressable>
          ))}
        </View>
        {allDay.length > 0 && <WeekBars {...props} drag={dragHand} heldID={drag.held?.held.drawn.event.id} items={allDay} place={place} />}
      </View>

      <View style={{ backgroundColor: colors.surfacePanel, borderTopLeftRadius: nativeRadii.surface, borderTopRightRadius: nativeRadii.surface, flex: 1, overflow: "hidden" }}>
        <ScrollView
          onScroll={(event) => { scrollY.current = event.nativeEvent.contentOffset.y; }}
          onScrollEndDrag={() => { scrollMinutes.current = minutesOf(place, scrollY.current); }}
          onMomentumScrollEnd={() => { scrollMinutes.current = minutesOf(place, scrollY.current); }}
          ref={scroll}
          refreshControl={onRefresh && <RefreshControl onRefresh={onRefresh} refreshing={refreshing && isActive} tintColor={colors.textSecondary} />}
          scrollEventThrottle={16}
          showsVerticalScrollIndicator={false}
        >
          <View style={{ height: bottom + (place.hours.to < 24 ? FOLDED : 0) + bottomInset + 12 }}>
            <Hours now={now} place={place} />
            {place.hours.from > 0 && <Night from={0} onPress={() => openNight(true)} to={place.hours.from} top={0} />}
            {place.hours.to < 24 && <Night from={place.hours.to} onPress={() => openNight(true)} to={24} top={bottom} />}
            {drawing.surface()}
            {place.days.map((day, column) => (
              <DayColumn
                canMove={canMove} column={column} drag={dragHand} heldID={drag.held?.held.drawn.event.id} items={timed} key={day} now={now}
                onDay={onDay} onOpen={onOpen} place={place} scrolled={scrolled} viewer={viewer}
              />
            ))}
            {draft && <DraftGhost draft={draft} onDraft={onDraft} place={place} />}
          </View>
        </ScrollView>
      </View>
      {drag.held && <DragGhost bottomInset={bottomInset} day={first} drag={{ ...drag, held: drag.held }} items={timed} now={now} viewer={viewer} width={width} />}
    </View>
  );
});

/** The night, folded while nothing is in it. */
function Night({ from, onPress, to, top }: { from: number; onPress: () => void; to: number; top: number }) {
  const { t } = useCalendarText();
  return (
    <Pressable
      accessibilityLabel={t("hours.open", { from, to })} accessibilityRole="button" hitSlop={{ bottom: 10, top: 10 }} onPress={onPress}
      style={{ alignItems: "center", height: FOLDED, justifyContent: "center", left: 0, position: "absolute", right: 0, top }}
    >
      <Text maxFontSizeMultiplier={1.4} style={{ color: colors.textSecondary, fontFamily: fonts.sans, fontSize: typeSizes[11], fontVariant: ["tabular-nums"], includeFontPadding: false }}>{t("hours.closed", { from, to })}</Text>
    </Pressable>
  );
}

/** Whole days lie under the names of their days and stay there while the hours scroll. */
function WeekBars({ canMove, days, drag, first, heldID, items, now, onCheck, onOpen, place, viewer, width }: Omit<WeekPageProps, "items"> & {
  drag: Parameters<typeof HoldToMove>[0]["drag"]; heldID?: string; items: readonly DayItem[]; place: HourPlace;
}) {
  const text = useCalendarText();
  const { fontScale } = useWindowDimensions();
  const [open, setOpen] = useState(false);
  const view = { days, startDay: first, today: today(now) };
  const folded = useMemo(() => packDayBars(items, view, ALL_DAY_FOLD.phoneWeek), [items, days, first, view.today]);
  const { bars, rows } = open ? packDayBars(items, view, null) : folded;
  const isFolding = folded.hidden.some((day) => day.length > 0);
  const placed = bars.map((bar) => {
    const x = bar.continuesBefore ? 0 : leftOf(place, bar.startCol);
    const right = bar.continuesAfter ? width : leftOf(place, bar.endCol) - place.gap;
    const w = right - x;
    // Two lines only for a name that one does not hold.
    const isLong = !isWide(w) || (bar.item.drawn.event.title.length * 6 + 26) * fontScale > w;
    return { bar, isLong, w, x };
  });
  const heights = Array.from({ length: rows }, (_, row) => (placed.some(({ bar, isLong }) => bar.row === row && isLong) ? 29 : 19) * fontScale);
  const topOf = (row: number) => heights.slice(0, row).reduce((sum, height) => sum + height + BAR_GAP, 0);
  const bottom = topOf(rows);
  const more = 18 * fontScale;
  const base = useRef(0);

  return (
    <View onLayout={(event) => { base.current = event.nativeEvent.layout.y; }} style={{ height: bottom + (isFolding ? more : 0) }}>
      {placed.map(({ bar, w, x }) => {
        const { drawn, id } = bar.item, h = heights[bar.row], y = topOf(bar.row);
        const style = { height: h, left: x, position: "absolute" as const, top: y, width: w };
        const block = (
          <EventBlock
            day={first} drawn={drawn} faded={id === heldID} height={h} layout="bar" now={now}
            note={bar.continuesAfter ? text.t("until", { end: text.day(bar.lastDay, { day: "numeric", month: "numeric" }) }) : undefined}
            onCheck={onCheck} onPress={onOpen} over={drawn.task ? 0 : bar.pastCols / (bar.endCol - bar.startCol)}
            straight={{ left: bar.continuesBefore, right: bar.continuesAfter }} style={{ flex: 1 }} viewer={viewer} width={w}
          />
        );
        if (bar.continuesBefore || !canMove(drawn.event)) return <View key={id} style={style}>{block}</View>;
        return (
          <HoldToMove
            box={() => ({ h, w: Math.min(w, place.columnWidth * 2), x, y: base.current + y })} drag={drag}
            held={{ drawn, end: drawn.event.end, layout: "bar", start: drawn.event.start }} key={id} style={style}
          >
            {block}
          </HoldToMove>
        );
      })}
      {isFolding && folded.hidden.map((hidden, column) => (open ? column === 0 : hidden.length > 0) && (
        <Pressable
          accessibilityRole="button" accessibilityState={{ expanded: open }} hitSlop={{ bottom: 10, top: 6 }} key={column} onPress={() => setOpen(!open)}
          style={{ height: more, justifyContent: "center", left: leftOf(place, column) + 3, position: "absolute", top: bottom, width: open ? width : place.columnWidth }}
        >
          <Text numberOfLines={1} style={{ color: colors.textSecondary, fontFamily: fonts.sans, fontSize: typeSizes[11], includeFontPadding: false }}>
            {open ? text.t("fold") : text.t("more", { count: hidden.length })}
          </Text>
        </Pressable>
      ))}
    </View>
  );
}
