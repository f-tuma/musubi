import { ALL_DAY_FOLD, packDayBars, type DayNumber } from "@musubi/calendar/view";
import { nativeRadii, typeSizes } from "@musubi/design-system";
import type { Event } from "@musubi/types";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, RefreshControl, Text, useWindowDimensions, View } from "react-native";
import { ScrollView } from "react-native-gesture-handler";
import { colors, fonts } from "@/constants/theme";
import { CalendarShapeMark } from "./CalendarShapeMark";
import { clockMinutes, dateAt, weekOf } from "./dates";
import { DRAFT, layoutDay, type RunItem } from "./dayLayout";
import { EventBlock } from "./EventBlock";
import { FreeSlot } from "./FreeSlot";
import { cutTo, drawnOn, timeOf, today, type CalendarItems, type DayItem } from "./items";
import type { Draft, Rect } from "./layout";
import { DragGhost, HoldToMove, KEEP_HEIGHT, snapMinutes, useDrag, type DropTarget } from "./drag";
import { ALL_DAY_DROP, DayHours, dayHours } from "./DayHours";
import { heightOf, minutesOf, yOf } from "./HourGrid";
import { tap } from "@/lib/haptics";
import { useSharedValue } from "react-native-reanimated";
import { NowLine } from "./NowLine";
import { useCalendarText } from "./text";
import type { Viewer } from "./viewer";

const RIGHT = 16, GAP = 4, HOUR = 3_600_000;
/** What is over still looks out above what runs now. */
const PEEK = 20;
/** How long a held block stays over a day before the day opens. */
const HOVER_MS = 500;

export type DayPageProps = {
  bottomInset: number;
  day: DayNumber;
  draft: Draft | null;
  isActive: boolean;
  items: CalendarItems;
  /** Raised to go to now again. */
  jumpKey: number;
  now: number;
  canMove: (event: Event) => boolean;
  /** The day a held block hangs over, or null when it is let go. */
  onDragDay: (day: DayNumber | null) => void;
  onMove: (event: Event, target: NonNullable<DropTarget>) => void;
  onCheck: (event: Event) => void;
  onDraft: (draft: Draft) => void;
  onOpen: (event: Event) => void;
  onRefresh?: () => void;
  refreshing: boolean;
  viewer: Viewer;
  weekStartsOn: 0 | 1;
  width: number;
};

/** One day as a run: what follows what, and how long is free in between. */
export const DayPage = memo(function DayPage(props: DayPageProps) {
  const { bottomInset, canMove, day, draft, items, jumpKey, now, onCheck, onDraft, onDragDay, onMove, onOpen, onRefresh, refreshing, viewer, weekStartsOn, width } = props;
  const text = useCalendarText();
  const { fontScale } = useWindowDimensions();
  const isToday = day === today(now);
  const gutter = 14 + 52 * Math.min(fontScale, 1.6), inner = width - gutter - RIGHT;

  const { allDay, layout } = useMemo(() => {
    const drawn = drawnOn(items, viewer, day, 1, now);
    const events: RunItem[] = [...drawn.timed];
    const time = timeOf(items, viewer, day);
    if (draft) events.push({ calendarIndex: -1, drawn: null, end: draft.end.getTime(), id: DRAFT, start: draft.start.getTime() });
    return {
      allDay: drawn.allDay,
      layout: layoutDay(cutTo(events, day), cutTo(drawn.tasks, day), time, isToday ? now : null, fontScale),
    };
  }, [items, viewer, day, now, draft, isToday, fontScale]);

  const scroll = useRef<ScrollView>(null);
  const [allDayHeight, setAllDayHeight] = useState(0);
  const target = useRef(0);
  target.current = isToday ? Math.max(0, allDayHeight + layout.current - PEEK) : 0;
  const isReady = allDay.length === 0 || allDayHeight > 0;
  useEffect(() => {
    if (isReady) scroll.current?.scrollTo({ animated: false, y: target.current });
  }, [jumpKey, isReady]);

  const add = (start: number, end: number) => onDraft({ end: new Date(Math.min(end, start + HOUR)), start: new Date(start) });
  /** The next full hour of today, or the morning of another day. */
  const firstHour = () => isToday ? new Date(now).setMinutes(60, 0, 0) : dateAt(day, 9 * 60).getTime();

  // A held event opens the real hours, with its own time under the finger.
  const scrollY = useRef(0), height = useRef(0), offset = useSharedValue(0), offsetNow = useRef(0);
  const [overDay, setOverDay] = useState(day);
  const hover = useRef<{ day: DayNumber; timer: ReturnType<typeof setTimeout> } | null>(null);
  const place = dayHours(overDay, gutter, inner, fontScale);
  const goTo = (value: number) => { offsetNow.current = value; offset.set(value); };
  const stopHover = () => { if (hover.current) clearTimeout(hover.current.timer); hover.current = null; };
  const drag = useDrag({
    edges: () => ({ bottom: height.current - bottomInset - KEEP_HEIGHT, top: ALL_DAY_DROP + 8 }),
    onDrop: (held, to) => onMove(held.drawn.event, to),
    scrollBy: (distance) => goTo(Math.min(Math.max(offsetNow.current + distance, -ALL_DAY_DROP), heightOf(place) - height.current / 2)),
    target: ({ blockY, fingerX, fingerY, hasLeft }) => {
      if (fingerY < 0) {
        // Over the strip of days: staying on one shows it.
        const next = weekOf(overDay, weekStartsOn) + Math.min(Math.max(Math.floor(((fingerX - 12) / (width - 24)) * 7), 0), 6);
        if (next !== hover.current?.day) {
          stopHover();
          hover.current = { day: next, timer: setTimeout(() => { setOverDay(next); onDragDay(next); tap(); }, HOVER_MS) };
        }
      } else stopHover();
      if (hasLeft && fingerY > height.current - bottomInset - KEEP_HEIGHT) return null;
      if (hasLeft && fingerY >= 0 && fingerY < ALL_DAY_DROP) return { day: overDay, minutes: null };
      return { day: overDay, minutes: snapMinutes(minutesOf(place, blockY + offsetNow.current)) };
    },
  });
  const isHeld = drag.held !== null;
  useEffect(() => { drag.hand.look(); }, [drag.hand, overDay]);
  useEffect(() => {
    if (!isHeld) return;
    return () => { stopHover(); setOverDay(day); onDragDay(null); };
  }, [isHeld, day, onDragDay]);
  const pick = (box: Rect, start: Date) => {
    const onPage = { ...box, y: box.y - scrollY.current };
    goTo(yOf(dayHours(day, gutter, inner, fontScale), clockMinutes(start)) - onPage.y);
    return onPage;
  };

  return (
   <View onLayout={(event) => { height.current = event.nativeEvent.layout.height; }} style={{ flex: 1 }}>
    <ScrollView
      onScroll={(event) => { scrollY.current = event.nativeEvent.contentOffset.y; }}
      scrollEventThrottle={16}
      contentContainerStyle={{ paddingBottom: bottomInset + 12, paddingTop: 12 }}
      ref={scroll}
      refreshControl={onRefresh && <RefreshControl onRefresh={onRefresh} refreshing={refreshing && props.isActive} tintColor={colors.textSecondary} />}
      showsVerticalScrollIndicator={false}
      style={{ flex: 1 }}
    >
      {allDay.length > 0 && (
        <View onLayout={(event) => setAllDayHeight(event.nativeEvent.layout.height)} style={{ paddingBottom: 10 }}>
          <AllDay day={day} gutter={gutter} items={allDay} now={now} onCheck={onCheck} onOpen={onOpen} viewer={viewer} width={inner} />
        </View>
      )}
      {layout.boxes.length === 0 && layout.freeAllDay && (
        <View style={{ paddingLeft: gutter, paddingRight: RIGHT }}>
          <FreeSlot label={text.t("free.allDay")} onPress={() => add(firstHour(), Infinity)} />
        </View>
      )}
      <View style={{ height: layout.height }}>
        {layout.labels.map(({ at, y }) => <TimeLabel key={at} width={gutter} y={y}>{text.time(at)}</TimeLabel>)}
        {layout.boxes.map((box) => {
          const frame = { height: box.height, left: gutter, position: "absolute" as const, top: box.y, width: inner };
          if (box.kind === "unknown") {
            return (
              <View key={box.key} style={[frame, { backgroundColor: colors.surfaceUnloaded, borderRadius: nativeRadii.free, justifyContent: "center", paddingHorizontal: 18 }]}>
                <Text numberOfLines={1} style={{ color: colors.textSecondary, fontFamily: fonts.sans, fontSize: typeSizes[15] }}>{text.t("free.unknown")}</Text>
              </View>
            );
          }
          if (box.kind === "free") {
            const length = text.length(box.end - box.start);
            const label = box.writeRange ? text.t("free.range", { end: text.time(box.end), length, start: text.time(box.start) }) : text.t("free.length", { length });
            return <FreeSlot key={box.key} label={label} onPress={() => add(box.start, box.end)} style={frame} />;
          }
          if (box.kind === "task") {
            return <EventBlock day={day} drawn={box.item.drawn} height={box.height} key={box.key} layout="line" now={now} onCheck={onCheck} onPress={onOpen} style={frame} viewer={viewer} width={inner} />;
          }
          const left = gutter + box.left * inner, boxWidth = box.width * inner - (box.left + box.width < 1 ? 3 : 0);
          const { drawn } = box.item;
          if (!drawn) return <DraftBlock key={box.key} item={box.item} style={[frame, { left, width: boxWidth }]} />;
          const at = [frame, { left, width: boxWidth }], { event } = drawn;
          const block = <EventBlock day={day} drawn={drawn} height={box.height} layout={box.layout} now={now} onPress={onOpen} style={{ flex: 1 }} viewer={viewer} width={boxWidth} />;
          if (box.item.start !== event.start.getTime() || !canMove(event)) return <View key={box.key} style={at}>{block}</View>;
          return (
            <HoldToMove
              box={() => pick({ h: box.height, w: boxWidth, x: left, y: 12 + allDayHeight + box.y }, event.start)} drag={drag}
              held={{ drawn, end: event.end, layout: box.layout, start: event.start }} key={box.key} style={at}
            >
              {block}
            </HoldToMove>
          );
        })}
        {layout.now !== null && <>
          <TimeLabel now width={gutter} y={layout.now}>{text.time(now)}</TimeLabel>
          <NowLine left={gutter} right={RIGHT} top={layout.now} />
        </>}
      </View>
    </ScrollView>
    {drag.held && <>
      <DayHours heldID={drag.held.held.drawn.event.id} isAllDay={drag.target?.minutes === null} items={items} now={now} offset={offset} place={place} viewer={viewer} />
      <DragGhost bottomInset={bottomInset} day={day} drag={{ ...drag, held: drag.held }} items={drawnOn(items, viewer, overDay, 1, now).timed} now={now} viewer={viewer} width={width} />
    </>}
   </View>
  );
});

/** Beside a block, and said in the block's own label. */
function TimeLabel({ children, now = false, width, y }: { children: string; now?: boolean; width: number; y: number }) {
  return (
    <View
      accessibilityElementsHidden importantForAccessibility="no-hide-descendants" pointerEvents="none"
      style={{ height: 40, justifyContent: "center", left: 14, position: "absolute", top: y - 20, width: width - 16 }}
    >
      <Text maxFontSizeMultiplier={1.6} style={{ color: now ? colors.accentPrimary : colors.textSecondary, fontFamily: fonts.sansSemibold, fontSize: typeSizes[13], fontVariant: ["tabular-nums"], includeFontPadding: false, lineHeight: 15 }}>
        {children}
      </Text>
    </View>
  );
}

/** The event that is being written, with its time. */
function DraftBlock({ item, style }: { item: RunItem; style: object }) {
  const text = useCalendarText();
  return (
    <View pointerEvents="none" style={[style, { borderColor: colors.controlFill, borderRadius: nativeRadii.block, borderWidth: 2, justifyContent: "center", paddingHorizontal: 16 }]}>
      <Text numberOfLines={1} style={{ color: colors.textPrimary, fontFamily: fonts.sansSemibold, fontSize: typeSizes[15] }}>
        {text.t("range", { end: text.time(item.end), start: text.time(item.start) })}
      </Text>
    </View>
  );
}

function AllDay({ day, gutter, items, now, onCheck, onOpen, viewer, width }: {
  day: DayNumber; gutter: number; items: readonly DayItem[]; now: number; onCheck: (event: Event) => void; onOpen: (event: Event) => void; viewer: Viewer; width: number;
}) {
  const text = useCalendarText();
  const { fontScale } = useWindowDimensions();
  const [open, setOpen] = useState(false);
  const row = 40 + 20 * (fontScale - 1);
  const view = { days: 1, startDay: day, today: today(now) };
  const isFolding = packDayBars(items, view, ALL_DAY_FOLD.phoneDay).hidden[0].length > 0;
  const { bars, hidden } = packDayBars(items, view, open ? null : ALL_DAY_FOLD.phoneDay);
  return (
    <View style={{ gap: GAP, paddingLeft: gutter, paddingRight: RIGHT }}>
      <TimeLabel width={gutter} y={20}>{text.t("allDay")}</TimeLabel>
      {[...bars].sort((a, b) => a.row - b.row).map(({ item, lastDay, pastCols }) => (
        <EventBlock
          day={day} drawn={item.drawn} height={row} key={item.id} layout="line" now={now}
          note={lastDay > day ? text.t("until", { end: text.day(lastDay, lastDay - day < 6 ? { weekday: "long" } : { day: "numeric", month: "numeric" }) }) : undefined}
          onCheck={onCheck} onPress={onOpen} over={item.drawn.task ? 0 : pastCols} style={{ height: row }} viewer={viewer} width={width}
        />
      ))}
      {isFolding && <More count={hidden[0].length} drawn={hidden[0]} height={row} onPress={() => setOpen(!open)} open={open} viewer={viewer} />}
    </View>
  );
}

/** What does not fit: the shapes of its calendars and how many there are. */
function More({ count, drawn, height, onPress, open, viewer }: { count: number; drawn: readonly DayItem[]; height: number; onPress: () => void; open: boolean; viewer: Viewer }) {
  const { t } = useCalendarText();
  const calendars = new Set(drawn.flatMap(({ drawn: { block } }) => (block?.kind === "event" ? [block.calendarID] : [])));
  return (
    <Pressable
      accessibilityRole="button" accessibilityState={{ expanded: open }} hitSlop={{ bottom: 2, top: 2 }} onPress={onPress}
      style={{ alignItems: "center", backgroundColor: colors.surfaceQuiet, borderRadius: nativeRadii.free, flexDirection: "row", gap: 6, height, paddingHorizontal: 18 }}
    >
      {[...calendars].slice(0, 4).map((id) => {
        const sign = viewer.sign(id);
        return sign && <CalendarShapeMark color={sign.tones.flat} key={id} shape={sign.shape} />;
      })}
      <Text numberOfLines={1} style={{ color: colors.textSecondary, flex: 1, fontFamily: fonts.sansSemibold, fontSize: typeSizes[15] }}>
        {open ? t("fold") : t("more", { count })}
      </Text>
    </Pressable>
  );
}
