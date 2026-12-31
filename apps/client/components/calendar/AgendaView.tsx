import { calendarPigment } from "@musubi/design-system";
import { useWaits, waitingLabel, WaitingMark } from "@/components/WaitingMark";
import { TaskStatusIcon } from "@/components/tasks/TaskStatusIcon";
import type { useCalendarTasks } from "@/hooks/useCalendarTasks";
import { ModeSwitch } from "@/components/cal/ModeSwitch";
import { Feather } from "@expo/vector-icons";
import { CalendarCoverageNotice } from "@/components/calendar/CalendarCoverageNotice";
import { expandCalendarView } from "@/lib/calendarExpansion";
import { resolveWidgetEventLink } from "@/lib/widgetEventLink";
import { CalendarExpansionError } from "@/components/calendar/CalendarExpansionError";
import { AddEventModal } from "@/components/calendar/AddEventModal";
import { CalendarFilterBar } from "@/components/calendar/CalendarFilterBar";
import { colors, fonts, styles } from "@/constants/theme";
import { Event } from "@musubi/types";
import { eventDay, isCalendarTask } from "@musubi/calendar";
import { useApi } from "@/services/api";
import { useCalendarsStore } from "@/store/useCalendarsStore";
import { addEvent, updateEvent, useShownEvents } from "@/services/eventChanges";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { presentEventDetail } from "@/store/useEventDetailStore";
import { RefreshControl, ScrollView, Text, View } from "react-native";
import Animated, { FadeIn } from "react-native-reanimated";
import { Tap } from "@/components/ui/Tap";
import { Empty } from "@/components/ui/Empty";
import { YearStamp } from "@/components/calendar/YearStamp";
import { useRefreshData } from "@/hooks/useRefreshData";
import { eventPigment } from "@/lib/eventPigment";
import { useSettingsStore } from "@/store/useSettingsStore";
import { formatTime } from "@/lib/datetimeFormat";
import { router, useLocalSearchParams } from "expo-router";
import * as Linking from "expo-linking";
import { showToast } from "@/components/ui/Toast";
import { userFacingError } from "@/lib/network";
import { useCurrentDay } from "@/hooks/useCurrentDay";

const dateKey = (d: Date) =>
  `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;

const PAGE = 14;
const RECURRENCE_HORIZON_YEARS = 2;

export default function AgendaTab({ calendarTasks }: { calendarTasks: ReturnType<typeof useCalendarTasks> }) {
  const api = useApi();
  const openCalendarTask = calendarTasks.open;
  const consumerTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const events = useShownEvents();
  const waits = useWaits();
  const {
    calendars,
    activeCals,
    soloCalId,
    toggleCal,
    soloCalendar,
    syncActiveCals,
  } = useCalendarsStore();
  const timeFormat = useSettingsStore((s) => s.timeFormat);
  const { eventId, occurrenceStart } = useLocalSearchParams<{
    eventId?: string;
    occurrenceStart?: string;
  }>();
  useEffect(() => {
    syncActiveCals(calendars);
  }, [calendars]);

  const [createOpen, setCreateOpen] = useState(false); // docked composer (FAB)

  const [shown, setShown] = useState(PAGE);
  const scrollRef = useRef<ScrollView>(null);
  const handledWidgetEvent = useRef<string | null>(null);
  // Filter changed → collapse to the first page and jump to top, so a toggle
  // only ever re-renders PAGE rows instead of the whole (possibly huge) list.
  useEffect(() => {
    setShown(PAGE);
    scrollRef.current?.scrollTo({ y: 0, animated: false });
  }, [activeCals]);

  const refresh = useRefreshData();
  const [refreshing, setRefreshing] = useState(false);
  const onRefresh = async function runRefresh() {
    setRefreshing(true);
    try {
      await refresh();
      await calendarTasks.refresh();
    } catch (e) {
      console.error(e);
      showToast({
        message: userFacingError(e, "Could not refresh agenda."),
        actionLabel: "Retry",
        onAction: () =>
          setTimeout(() => {
            void runRefresh();
          }, 320),
      });
    } finally {
      setRefreshing(false);
    }
  };

  const calendarById = useMemo(
    () => new Map(calendars.map((c) => [c.id, c])),
    [calendars],
  );

  const currentDay = useCurrentDay();
  const todayKey = useMemo(() => dateKey(currentDay), [currentDay]);

  const expansion = useMemo(() => {
    const now = new Date();
    const recurrenceStart = eventDay(now).startOf("day").toDate();
    const recurrenceEnd = new Date(recurrenceStart);
    recurrenceEnd.setFullYear(
      recurrenceEnd.getFullYear() + RECURRENCE_HORIZON_YEARS,
    );

    // One-off events can remain visible however far away they are. Recurring
    // series need a finite window, so materialize their upcoming occurrences
    // for the next two years before applying the normal agenda filters.
    return expandCalendarView(events, recurrenceStart, recurrenceEnd,
      { consumerTimeZone, includeAllNonRecurring: true });
  }, [events, currentDay, consumerTimeZone]);

  const groups = useMemo(() => {
    const now = new Date();
    const sorted = [...expansion.events, ...calendarTasks.items]
      .filter(
        (e) =>
          (e.isAllDay
            ? // all-day: keep today or later by CALENDAR day — its raw UTC-midnight
              // instant is already "past" by mid-morning, which wrongly hid it.
              !eventDay(e.start, true).isBefore(eventDay(now), "day")
            : e.start > now) && e.calendars.some((id) => activeCals.has(id)),
      )
      .sort((a, b) => a.start.getTime() - b.start.getTime());
    const result: { date: Date; items: Event[] }[] = [];
    let lastKey = "";
    for (const e of sorted) {
      // Normalize all-day events (stored as UTC-midnight) to their calendar day in
      // the local frame via eventDay, so both the grouping key AND the displayed
      // date (g.date.toLocaleString) land on the right day in any tz. Timed events
      // pass through unchanged.
      const d = eventDay(e.start, e.isAllDay).toDate();
      const key = dateKey(d);
      if (key === lastKey) {
        result[result.length - 1].items.push(e);
      } else {
        result.push({ date: d, items: [e] });
        lastKey = key;
      }
    }
    return result;
  }, [expansion.events, calendarTasks.items, activeCals, currentDay]);

  // Store write, not setState — opening the detail must not re-render the
  // (long) agenda list. The modal lives in GlobalEventModals.
  const openEventDetail = useCallback(
    (event: Event) => { if (!openCalendarTask(event)) presentEventDetail(events, event); },
    [events, openCalendarTask],
  );

  const openWidgetEvent = useCallback(
    (id: string, startValue?: string): boolean => {
      const selected = resolveWidgetEventLink(events, new Set(calendarById.keys()), id, startValue, consumerTimeZone);
      if (!selected) return false;
      presentEventDetail(events, selected);
      return true;
    },
    [events, calendarById, consumerTimeZone],
  );

  // Query params cover a cold launch. The URL listener also handles tapping
  // the same widget row again while Agenda is already mounted.
  useEffect(() => {
    if (!eventId) return;
    const key = `${eventId}:${occurrenceStart ?? ""}`;
    if (handledWidgetEvent.current === key) return;
    if (openWidgetEvent(eventId, occurrenceStart))
      handledWidgetEvent.current = key;
  }, [eventId, occurrenceStart, openWidgetEvent]);

  useEffect(() => {
    const subscription = Linking.addEventListener("url", ({ url }) => {
      const parsed = Linking.parse(url);
      if (parsed.hostname !== "agenda") return;
      const idParam = parsed.queryParams?.eventId;
      const startParam = parsed.queryParams?.occurrenceStart;
      const id = Array.isArray(idParam) ? idParam[0] : idParam;
      const start = Array.isArray(startParam) ? startParam[0] : startParam;
      if (typeof id !== "string") return;
      if (openWidgetEvent(id, typeof start === "string" ? start : undefined)) {
        handledWidgetEvent.current = `${id}:${start ?? ""}`;
      }
    });
    return () => subscription.remove();
  }, [openWidgetEvent]);

  // Year dividers are direct ScrollView children so stickyHeaderIndices can
  // pin them: the year stays at the top until the next year's divider pushes
  // it off. Solid background + padding (not margin) so rows don't show
  // through while pinned.
  const stickyIndices: number[] = [];
  const rows: React.JSX.Element[] = [];
  groups.slice(0, shown).forEach((g, i, sliced) => {
    if (i === 0 || sliced[i - 1].date.getFullYear() !== g.date.getFullYear()) {
      stickyIndices.push(rows.length);
      rows.push(
        <View
          key={`year-${g.date.getFullYear()}`}
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 10,
            paddingTop: 14,
            paddingBottom: 2,
            backgroundColor: colors.surfaceCanvas,
          }}
        >
          <YearStamp date={g.date} full />
          <View style={{ flex: 1, height: 1, backgroundColor: colors.borderSubtle }} />
        </View>,
      );
    }
    rows.push(
      <Animated.View key={g.date.toISOString()} entering={FadeIn.duration(250)}>
        <View style={styles.timelineRow}>
          <View style={{ flex: 1 }}>
            <Text style={styles.timelineDay}>
              {g.date.toLocaleString("en-UK", { day: "2-digit" })}
            </Text>
            <Text style={styles.timelineMonth}>
              {g.date.toLocaleString("en-UK", { month: "short" }).toUpperCase()}
            </Text>
          </View>
          <View style={{ flex: 4, justifyContent: "flex-end" }}>
            <Text
              style={{
                fontFamily: fonts.sans,
                fontSize: 12,
                color: colors.textSecondary,
              }}
            >
              {g.date.toLocaleString("en-UK", { weekday: "long" })}
            </Text>
            {dateKey(g.date) === todayKey && (
              <Text
                style={{
                  fontFamily: fonts.sans,
                  fontSize: 12,
                  color: colors.textSecondary,
                }}
              >
                TODAY
              </Text>
            )}
          </View>
        </View>
        <View>
          {g.items.map((e) => (
            <Tap
              onPress={() => openEventDetail(e)}
              key={e.id}
              accessibilityLabel={
                (e.isAllDay
                  ? `All-day event, ${e.title || "Untitled event"}`
                  : `${e.title || "Untitled event"}, ${formatTime(e.start, timeFormat)} to ${formatTime(e.end, timeFormat)}`) + waitingLabel(waits(e))
              }
              style={styles.timelineRow}
            >
              <View style={{ flex: 1 }}>
                <Text
                  style={{
                    fontFamily: fonts.sans,
                    fontSize: 12,
                    color: colors.textSecondary,
                  }}
                >
                  {formatTime(e.start, timeFormat)}
                </Text>
                <Text
                  style={{
                    fontFamily: fonts.sans,
                    fontSize: 12,
                    color: colors.textSecondary,
                  }}
                >
                  {formatTime(e.end, timeFormat)}
                </Text>
              </View>
              <View style={{ flexDirection: "row", flex: 4 }}>
                <View
                  style={{
                    width: 1,
                    backgroundColor: eventPigment(e, calendarById).color,
                    alignSelf: "stretch",
                  }}
                />
                <View style={{ paddingLeft: 16, justifyContent: "center" }}>
                  <Text style={styles.timelineTitle}><WaitingMark item={e} />{isCalendarTask(e) ? <><TaskStatusIcon status={e.calendarTask.status} size={14} color={colors.textPrimary} />{" "}<Text style={{ textDecorationLine: e.calendarTask.status === "completed" ? "line-through" : "none" }}>{e.title}</Text></> : e.title}</Text>
                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 8,
                    }}
                  >
                    {e.calendars.map((c) => (
                      <View
                        key={c}
                        style={{
                          flexDirection: "row",
                          gap: 4,
                          alignItems: "center",
                        }}
                      >
                        <View
                          style={[
                            styles.colorDot,
                            calendarById.has(c) && {
                              backgroundColor: calendarPigment(calendarById.get(c)!.color).color,
                            },
                          ]}
                        />
                        <Text style={styles.timelineMeta}>
                          {calendarById.get(c)?.name ?? ""}
                        </Text>
                      </View>
                    ))}
                  </View>
                </View>
              </View>
            </Tap>
          ))}
        </View>
      </Animated.View>,
    );
  });

  return (
    <View style={styles.screen}>
      {calendarTasks.detail}
      <View style={[styles.header, { zIndex: 30, flexDirection: "row", justifyContent: "space-between", alignItems: "center" }]}>
        <ModeSwitch mode="agenda" onAgenda={() => {}} onChange={view => router.setParams({ view })}
          trigger={open => <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}><Text style={styles.screenTitle}>Agenda</Text><Feather name={open ? "chevron-up" : "chevron-down"} size={16} color={colors.textSecondary} /></View>} />
        <CalendarCoverageNotice calendars={calendars.filter(calendar => activeCals.has(calendar.id))} />
      </View>
      <CalendarFilterBar
        calendars={calendars}
        activeCals={activeCals}
        soloCalId={soloCalId}
        onToggle={toggleCal}
        onSolo={soloCalendar}
      />
      <ScrollView
        ref={scrollRef}
        style={{ paddingHorizontal: 16 }}
        refreshControl={
          <RefreshControl refreshing={refreshing} onRefresh={onRefresh} />
        }
        showsVerticalScrollIndicator={false}
        scrollEventThrottle={16}
        onScroll={({ nativeEvent }) => {
          const { layoutMeasurement, contentOffset, contentSize } = nativeEvent;
          const fromBottom =
            contentSize.height - contentOffset.y - layoutMeasurement.height;
          if (fromBottom < 400)
            setShown((s) => Math.min(s + PAGE, groups.length));
        }}
        stickyHeaderIndices={stickyIndices}
      >
        {expansion.error ? (
          <CalendarExpansionError message={expansion.error} onRetry={onRefresh} refreshing={refreshing} />
        ) : groups.length === 0 ? (
          <Empty text="No events ahead" />
        ) : (
          rows
        )}
      </ScrollView>
      {/* FAB hides while the docked composer is open (mirrors the home screen). */}
      {!createOpen && (
        <Animated.View entering={FadeIn.duration(400)}>
          <Tap
            style={styles.fab}
            haptic="thump"
            onPress={() => setCreateOpen(true)}
            accessibilityLabel="Create event"
          >
            <Text
              style={{ color: colors.controlOnFill, fontSize: 28, lineHeight: 30 }}
            >
              +
            </Text>
          </Tap>
        </Animated.View>
      )}
      {/* Create — docked composer above the tab bar; its keyboard handling keeps
          the focused field visible (unlike the classic modal). */}
      <AddEventModal
        docked
        visible
        peekVisible={createOpen}
        anchor={new Date()}
        onClose={() => setCreateOpen(false)}
        onSave={(e, options) => addEvent(e, api, options)}
        onEdit={async (e, options) => {
          await updateEvent(e, api, options);
          return true;
        }}
        calendars={calendars}
      />
    </View>
  );
}
