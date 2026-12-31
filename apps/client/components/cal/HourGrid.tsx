import { placeOverlaps, type DayNumber, type OpenHours, type OverlapMore, type PlacedBlock } from "@musubi/calendar/view";
import { nativeRadii, typeSizes } from "@musubi/design-system";
import type { Event } from "@musubi/types";
import { memo, useMemo } from "react";
import { Pressable, Text, View } from "react-native";
import { colors, fonts } from "@/constants/theme";
import { useSettingsStore } from "@/store/useSettingsStore";
import { HoldToMove, type Drag } from "./drag";
import { clockMinutes, dateAt } from "./dates";
import { EventBlock } from "./EventBlock";
import { cutTo, today, type TimedItem } from "./items";
import type { Rect } from "./layout";
import { NowLine } from "./NowLine";
import { useCalendarText } from "./text";
import type { Viewer } from "./viewer";

const HALF_HOUR = 1_800_000;
/** Wide enough for whole names and times. */
export const isWide = (columnWidth: number) => columnWidth > 90;

/** Where the hours of the days stand, all in the content that scrolls. */
export type HourPlace = {
  columnWidth: number;
  days: readonly DayNumber[];
  gap: number;
  gutter: number;
  hour: number;
  hours: OpenHours;
  /** The height of the folded night above. */
  top: number;
};

export const yOf = (place: HourPlace, minutes: number) => place.top + (minutes / 60 - place.hours.from) * place.hour;
export const minutesOf = (place: HourPlace, y: number) => ((y - place.top) / place.hour + place.hours.from) * 60;
export const leftOf = (place: HourPlace, column: number) => place.gutter + column * place.columnWidth;
export const heightOf = (place: HourPlace) => (place.hours.to - place.hours.from) * place.hour;

/** The background: a column a day, today darker, and a line at each hour. */
export const Hours = memo(function Hours({ now, place }: { now: number; place: HourPlace }) {
  const is12h = useSettingsStore((state) => state.timeFormat) === "12h";
  const { columnWidth, days, gap, gutter, hour, hours, top } = place;
  const height = heightOf(place), current = today(now);
  return (
    <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" pointerEvents="none" style={{ height, left: 0, position: "absolute", right: 0, top }}>
      {days.map((day, column) => (
        <View key={day} style={{ backgroundColor: day === current ? colors.surfaceToday : colors.surfaceQuiet, bottom: 0, left: gutter + column * columnWidth, position: "absolute", top: 0, width: columnWidth - gap }} />
      ))}
      {Array.from({ length: hours.to - hours.from }, (_, index) => {
        const at = hours.from + index;
        return (
          <View key={at} style={{ left: 0, position: "absolute", right: 0, top: index * hour }}>
            {index > 0 && <View style={{ backgroundColor: colors.borderMedium, height: 1, left: gutter, opacity: 0.6, position: "absolute", right: 0 }} />}
            {(index > 0 || top > 0) && (
              <Text style={{ color: colors.textSecondary, fontFamily: fonts.sans, fontSize: typeSizes[11], fontVariant: ["tabular-nums"], includeFontPadding: false, left: 0, lineHeight: 14, position: "absolute", textAlign: "center", top: index > 0 ? -7 : 1, width: gutter }}>
                {is12h ? at % 12 || 12 : at}
              </Text>
            )}
          </View>
        );
      })}
    </View>
  );
});

type ColumnProps = {
  canMove: (event: Event) => boolean;
  column: number;
  drag?: Pick<Drag, "hand" | "x" | "y">;
  /** The block that is held: its place stays, faded. */
  heldID?: string;
  items: readonly TimedItem[];
  now: number;
  onDay?: (day: DayNumber) => void;
  onOpen?: (event: Event) => void;
  place: HourPlace;
  /** From the content to the page, where it is scrolled now. */
  scrolled: () => number;
  /** One day has room for every block beside the others. */
  single?: boolean;
  viewer: Viewer;
};

/** The events of one day at their true times. */
export const DayColumn = memo(function DayColumn({ canMove, column, drag, heldID, items, now, onDay, onOpen, place, scrolled, single = false, viewer }: ColumnProps) {
  const day = place.days[column], width = place.columnWidth - place.gap, wide = isWide(width);
  const { blocks, more } = useMemo(() => {
    // A shorter event takes the room of half an hour, so its name has a line.
    const drawn = cutTo(items, day).map((item) => ({ ...item, end: Math.max(item.end, item.start + HALF_HOUR) }));
    return placeOverlaps(drawn, single ? "beside" : "phone-week");
  }, [items, day, single]);
  const from = dateAt(day).getTime();
  const at = (instant: number) => (instant - from) / 60_000;

  const rectOf = ({ beside, item, step, steps, until }: PlacedBlock<TimedItem>): Rect => {
    const y = yOf(place, at(item.start)), h = Math.max(((item.end - item.start) / 3_600_000) * place.hour - 2, 16);
    const left = leftOf(place, column);
    if (single) return { h, w: (width * (until - step)) / steps - (until < steps ? 3 : 0), x: left + (width * step) / steps, y };
    const inset = step * (wide ? width * 0.25 : 4.5), room = (width - inset) / beside.count;
    return { h, w: room - (beside.count > 1 ? 1 : 0), x: left + inset + beside.index * room, y };
  };

  return (
    <>
      {blocks.map((block) => {
        const { drawn, end, id, start } = block.item;
        const rect = rectOf(block);
        const content = (
          <EventBlock
            day={day} drawn={drawn} faded={id === heldID} height={rect.h} layout={single ? "column" : "week"} now={now} onPress={onOpen}
            raised={!single && block.step > 0} shapeOnly={!wide && block.beside.count > 1} style={{ flex: 1 }} viewer={viewer} width={rect.w}
          />
        );
        const style = { height: rect.h, left: rect.x, position: "absolute" as const, top: rect.y, width: rect.w };
        const isWhole = start === drawn.event.start.getTime() && end >= Math.min(drawn.event.end.getTime(), start + HALF_HOUR);
        if (!drag || !isWhole || !canMove(drawn.event)) return <View key={id} style={style}>{content}</View>;
        return (
          <HoldToMove
            box={() => ({ ...rect, y: rect.y - scrolled() })} drag={drag}
            held={{ drawn, end: drawn.event.end, layout: single ? "column" : "week", start: drawn.event.start }} key={id} style={style}
          >
            {content}
          </HoldToMove>
        );
      })}
      {more.map((card) => <MoreCard card={card} key={card.start} onPress={() => onDay?.(day)} rect={{
        h: Math.max(((card.end - card.start) / 3_600_000) * place.hour - 2, 30), w: width * 0.62,
        x: leftOf(place, column) + width * 0.38, y: yOf(place, at(card.start)),
      }} />)}
      {day === today(now) && <NowLine left={leftOf(place, column)} top={yOf(place, clockMinutes(new Date(now)))} width={width} />}
    </>
  );
});

function MoreCard({ card, onPress, rect }: { card: OverlapMore<TimedItem>; onPress: () => void; rect: Rect }) {
  const { t } = useCalendarText();
  return (
    <Pressable
      accessibilityHint={t("day.open")} accessibilityRole="button" onPress={onPress}
      style={{ backgroundColor: colors.surfacePanel, borderRadius: nativeRadii.weekBlock, height: rect.h, left: rect.x, padding: 3, position: "absolute", top: rect.y, width: rect.w }}
    >
      <Text style={{ color: colors.textPrimary, fontFamily: fonts.sansSemibold, fontSize: typeSizes[11], includeFontPadding: false, lineHeight: 12 }}>{t("more", { count: card.items.length })}</Text>
    </Pressable>
  );
}
