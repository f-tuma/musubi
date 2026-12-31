import type { DayNumber } from "@musubi/calendar/view";
import { typeSizes } from "@musubi/design-system";
import type { Event } from "@musubi/types";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { RefreshControl, SectionList, Text, useWindowDimensions, View } from "react-native";
import { Empty } from "@/components/ui/Empty";
import { colors, fonts } from "@/constants/theme";
import { EventBlock } from "./EventBlock";
import { daysOf, today, type CalendarItems } from "./items";
import { useCalendarText } from "./text";
import type { Drawn, Viewer } from "./viewer";

const PAGE = 40, RIGHT = 16;

type Row = { drawn: Drawn; id: string; lastDay: DayNumber; startDay: DayNumber };
type Section = { data: Row[]; day: DayNumber };

/** What comes, from one day on: the first `limit` items, by the day they begin. */
export function agendaSections(items: CalendarItems, viewer: Viewer, from: DayNumber, now: number, limit: number): { hasMore: boolean; sections: Section[] } {
  const rows = [...items.events, ...items.tasks]
    .map((event) => ({ event, range: daysOf(event, viewer.timeZone) }))
    // What runs from before is on the first day. Of today only what is not over.
    .filter(({ event, range }) => range.endDay > from && (from !== today(now) || event.isAllDay || event.end.getTime() > now))
    .map(({ event, range }) => ({ event, range, startDay: Math.max(range.startDay, from) }))
    .sort((a, b) => a.startDay - b.startDay || Number(b.event.isAllDay) - Number(a.event.isAllDay)
      || a.event.start.getTime() - b.event.start.getTime() || viewer.indexOf(a.event) - viewer.indexOf(b.event));
  const sections: Section[] = [];
  let count = 0;
  for (const { event, range, startDay } of rows) {
    const last = sections.at(-1);
    if (count >= limit && last?.day !== startDay) return { hasMore: true, sections };
    // Someone else's whole day says nothing about a time that is taken.
    const drawn = viewer.draw(event, now);
    if (!drawn) continue;
    count++;
    const row = { drawn, id: event.id, lastDay: range.endDay - 1, startDay };
    if (last?.day === startDay) last.data.push(row);
    else sections.push({ data: [row], day: startDay });
  }
  return { hasMore: false, sections };
}

export type AgendaPageProps = {
  bottomInset: number;
  from: DayNumber;
  items: CalendarItems;
  jumpKey: number;
  now: number;
  onCheck: (event: Event) => void;
  onOpen: (event: Event) => void;
  onRefresh?: () => void;
  refreshing: boolean;
  viewer: Viewer;
  width: number;
};

/** Everything ahead in one list. */
export const AgendaPage = memo(function AgendaPage({ bottomInset, from, items, jumpKey, now, onCheck, onOpen, onRefresh, refreshing, viewer, width }: AgendaPageProps) {
  const text = useCalendarText();
  const { fontScale } = useWindowDimensions();
  const [limit, setLimit] = useState(PAGE);
  const { hasMore, sections } = useMemo(() => agendaSections(items, viewer, from, now, limit), [items, viewer, from, now, limit]);
  const list = useRef<SectionList<Row, Section>>(null);
  useEffect(() => {
    setLimit(PAGE);
    list.current?.getScrollResponder()?.scrollTo({ animated: false, y: 0 });
  }, [from, jumpKey]);
  const current = today(now), gutter = 14 + 52 * Math.min(fontScale, 1.6), inner = width - gutter - RIGHT;
  const height = 44 + 22 * (fontScale - 1);

  return (
    <SectionList
      contentContainerStyle={{ paddingBottom: bottomInset + 16 }}
      initialNumToRender={14}
      keyExtractor={({ id }) => id}
      ListEmptyComponent={items.known ? <Empty text={text.t("agenda.empty")} /> : <Empty text={text.t("free.unknown")} />}
      onEndReached={() => { if (hasMore) setLimit(limit + PAGE); }}
      ref={list}
      refreshControl={onRefresh && <RefreshControl onRefresh={onRefresh} refreshing={refreshing} tintColor={colors.textSecondary} />}
      renderItem={({ item: { drawn, id, lastDay, startDay } }) => {
        const { event } = drawn;
        const isLate = !event.isAllDay && lastDay === startDay;
        return (
          <View key={id} style={{ alignItems: "center", flexDirection: "row", paddingBottom: 4, paddingRight: RIGHT }}>
            <Text
              accessibilityElementsHidden importantForAccessibility="no" maxFontSizeMultiplier={1.6} numberOfLines={2}
              style={{ color: colors.textSecondary, fontFamily: fonts.sansSemibold, fontSize: typeSizes[13], fontVariant: ["tabular-nums"], paddingLeft: 14, width: gutter }}
            >
              {event.isAllDay ? text.t("allDay") : text.time(event.start)}
            </Text>
            <EventBlock
              day={startDay} drawn={drawn} height={height} layout="line" now={now}
              note={isLate || lastDay <= startDay ? undefined : text.t("until", { end: text.day(lastDay, { day: "numeric", month: "numeric" }) })}
              onCheck={onCheck} onPress={onOpen} over={event.isAllDay ? 0 : undefined} style={{ flex: 1, height }} viewer={viewer} width={inner}
            />
          </View>
        );
      }}
      renderSectionHeader={({ section: { day } }) => (
        <View accessibilityRole="header" style={{ alignItems: "baseline", backgroundColor: colors.surfacePanel, flexDirection: "row", gap: 8, paddingBottom: 6, paddingHorizontal: 14, paddingTop: 14 }}>
          <Text style={{ color: colors.textPrimary, fontFamily: fonts.sansSemibold, fontSize: typeSizes[16] }}>
            {text.day(day, { day: "numeric", month: "long", weekday: "long", ...(text.day(day, { year: "numeric" }) === text.day(current, { year: "numeric" }) ? {} : { year: "numeric" }) })}
          </Text>
          {day === current && <Text style={{ color: colors.accentPrimary, fontFamily: fonts.sansSemibold, fontSize: typeSizes[13] }}>{text.t("state.today")}</Text>}
        </View>
      )}
      sections={sections}
      showsVerticalScrollIndicator={false}
      stickySectionHeadersEnabled
      style={{ flex: 1 }}
    />
  );
});
