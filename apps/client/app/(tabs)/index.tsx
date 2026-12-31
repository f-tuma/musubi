import { CalendarViews, type CalendarView } from "@/components/cal/CalendarViews";
import { CalendarCoverageNotice } from "@/components/calendar/CalendarCoverageNotice";
import { styles } from "@/constants/theme";
import { AddEventModal, DOCK_PEEK } from "@/components/calendar/AddEventModal";
import { CalendarFilterBar } from "@/components/calendar/CalendarFilterBar";
import { CalendarHeader } from "@/components/calendar/CalendarHeader";
import CalendarWidgetSettingsModal from "@/components/calendar/CalendarWidgetSettingsModal";
import type { Draft } from "@/components/cal/layout";
import { useCallback, useEffect, useRef, useState } from "react";
import { router, useFocusEffect, useLocalSearchParams } from "expo-router";
import { BackHandler, View } from "react-native";
import { useSharedValue } from "react-native-reanimated";
import { type Event } from "@musubi/types";
import { addEvent, updateEvent, useShownEvents } from "@/services/eventChanges";
import { useImportStore } from "@/store/useImportStore";
import { presentEventDetail, useEditComposerStore } from "@/store/useEventDetailStore";
import { useCalendarsStore } from "@/store/useCalendarsStore";
import { useSettingsStore } from "@/store/useSettingsStore";
import { useApi } from "@/services/api";
import { useRefreshData } from "@/hooks/useRefreshData";
import { useTaskCollection } from "@/hooks/useTaskCollection";
import { resolveWidgetEventLink } from "@/lib/widgetEventLink";
import { showToast } from "@/components/ui/Toast";
import { userFacingError } from "@/lib/network";

const ITEM_TYPES = new Set(["events", "tasks", "meetings"] as const);
/** The stored value "schedule" is shown as Agenda. */
const viewOf = (stored: string): CalendarView => stored === "week" || stored === "day" || stored === "month" ? stored : "agenda";

export default function MainTab() {
  const api = useApi();
  const events = useShownEvents();
  const { defaultCalendarView } = useSettingsStore();

  const {
    calendars,
    activeCals,
    soloCalId,
    toggleCal,
    soloCalendar,
    syncActiveCals,
  } = useCalendarsStore();
  useEffect(() => {
    syncActiveCals(calendars);
  }, [calendars, syncActiveCals]);

  const [calView, setCalView] = useState<CalendarView>(viewOf(defaultCalendarView));
  const [date, setDate] = useState(new Date());
  const [jumpKey, setJumpKey] = useState(0);
  /** The day came from a month, so Back returns there. */
  const [fromMonth, setFromMonth] = useState(false);
  useEffect(() => { setCalView(viewOf(defaultCalendarView)); }, [defaultCalendarView]);
  const goTo = useCallback((target: Date) => { setDraft(null); setDate(target); setJumpKey((key) => key + 1); }, []);

  const [draft, setDraft] = useState<Draft | null>(null);
  const [dockHidden, setDockHidden] = useState(false); // X hides the sheet until the next draft
  const handleDraftChange = useCallback((d: Draft | null) => {
    setDraft(d);
    setDockHidden(false);
  }, []);
  const refresh = useRefreshData();
  const { refresh: refreshTasks } = useTaskCollection();
  const refreshRef = useRef({ events: refresh, tasks: refreshTasks });
  useEffect(() => {
    refreshRef.current = { events: refresh, tasks: refreshTasks };
  }, [refresh, refreshTasks]);
  const [refreshing, setRefreshing] = useState(false);
  const onRefresh = useCallback(async function runRefresh() {
    setRefreshing(true);
    try {
      const current = refreshRef.current;
      const eventsRead = current.events();
      // The event refresh triggers provider sync first. Read tasks afterwards,
      // including when events fail, without triggering that provider sync twice.
      const results = await Promise.allSettled([
        eventsRead,
        eventsRead.catch(() => undefined).then(() => current.tasks()),
      ]);
      const failure = results.find(result => result.status === "rejected");
      if (failure?.status === "rejected") throw failure.reason;
    } catch (e) {
      console.error(e);
      showToast({
        message: userFacingError(e, "Could not refresh calendars."),
        actionLabel: "Retry",
        // Let the current toast finish dismissing before a fast offline
        // failure raises the next one; otherwise its hide animation wins.
        onAction: () =>
          setTimeout(() => {
            void runRefresh();
          }, 320),
      });
    } finally {
      setRefreshing(false);
    }
  }, []);

  const drill = useSharedValue(0);
  useEffect(() => { drill.set(fromMonth ? 1 : 0); }, [drill, fromMonth]);
  const changeView = useCallback((next: CalendarView) => {
    setDraft(null);
    setFromMonth(false);
    setCalView(next);
    setJumpKey((key) => key + 1);
  }, []);
  const openDay = useCallback((day: Date) => {
    setFromMonth(calView === "month");
    setCalView("day");
    goTo(day);
  }, [calView, goTo]);
  const backToMonth = useCallback(() => changeView("month"), [changeView]);
  useFocusEffect(
    useCallback(() => {
      if (!fromMonth) return;
      const subscription = BackHandler.addEventListener("hardwareBackPress", () => { backToMonth(); return true; });
      return () => subscription.remove();
    }, [fromMonth, backToMonth]),
  );

  const { calendarWidgetId, eventId, occurrenceStart, time, view, widgetAdd, widgetRefresh } = useLocalSearchParams<{
    calendarWidgetId?: string;
    eventId?: string;
    occurrenceStart?: string;
    time?: string;
    view?: string;
    widgetAdd?: string;
    widgetRefresh?: string;
  }>();
  useEffect(() => {
    if (widgetAdd !== "1" || !calendars.length) return;
    router.setParams({ widgetAdd: "" });
    useEditComposerStore.getState().open();
  }, [widgetAdd, calendars]);
  useEffect(() => {
    if (widgetRefresh !== "1") return;
    router.setParams({ widgetRefresh: "" });
    void onRefresh();
  }, [widgetRefresh, onRefresh]);
  useEffect(() => {
    if (view) changeView(viewOf(view));
  }, [view, changeView]);
  useEffect(() => {
    const at = Number(time);
    if (time && Number.isFinite(at)) goTo(new Date(at));
  }, [time, goTo]);
  // The event may load after the link opened the app; it opens once.
  const openedLink = useRef("");
  useEffect(() => {
    const key = `${eventId}:${occurrenceStart ?? ""}`;
    if (!eventId || openedLink.current === key) return;
    const event = resolveWidgetEventLink(events, new Set(calendars.map(({ id }) => id)), eventId, occurrenceStart, Intl.DateTimeFormat().resolvedOptions().timeZone);
    if (!event) return;
    openedLink.current = key;
    presentEventDetail(events, event);
  }, [calendars, eventId, events, occurrenceStart]);

  const [calendarWidgetSettingsId, setCalendarWidgetSettingsId] = useState<number | null>(null);
  useEffect(() => {
    const id = Number(calendarWidgetId);
    if (!calendarWidgetId || !Number.isInteger(id) || id < 0) return;
    setCalendarWidgetSettingsId(id);
  }, [calendarWidgetId]);
  const closeCalendarWidgetSettings = useCallback(() => {
    setCalendarWidgetSettingsId(null);
    router.setParams({ calendarWidgetId: "" });
  }, []);

  // An .ics opened via the OS (parsed in app/_layout) → open the composer prefilled.
  const importPending = useImportStore((s) => s.pending);
  useEffect(() => {
    if (!importPending) return;
    useEditComposerStore.getState().open({
      title: importPending.title,
      start: importPending.start,
      end: importPending.end,
      isAllDay: importPending.isAllDay,
      description: importPending.description ?? null,
      location: importPending.location ?? null,
    } as Event); // no id → composer treats it as a new event
    useImportStore.getState().setPending(null);
  }, [importPending]);

  return (
    <View style={styles.screen}>
      <CalendarHeader
        anchorDate={date}
        calMode={calView === "agenda" ? "schedule" : calView}
        drillProgress={drill}
        info={<CalendarCoverageNotice calendars={calendars.filter(calendar => activeCals.has(calendar.id))} />}
        onAgenda={() => changeView("agenda")}
        onBackToMonth={fromMonth ? backToMonth : undefined}
        onModeChange={(mode) => changeView(viewOf(mode))}
        onRefresh={onRefresh}
        onTodayPress={() => goTo(new Date())}
        refreshing={refreshing}
      />
      <CalendarFilterBar
        activeCals={activeCals}
        calendars={calendars}
        onSolo={soloCalendar}
        onToggle={toggleCal}
        soloCalId={soloCalId}
      />
      <CalendarViews
        bottomInset={draft ? DOCK_PEEK : 0}
        date={date}
        draft={draft}
        itemTypes={ITEM_TYPES}
        jumpKey={jumpKey}
        onDateChange={setDate}
        onDraftChange={setDraft}
        onOpenDay={openDay}
        onRefresh={onRefresh}
        profile={null}
        refreshing={refreshing}
        shown={activeCals}
        view={calView}
      />
      {draft && (
        <AddEventModal
          docked
          visible
          peekVisible
          anchor={date}
          startingDate={draft.start}
          endingDate={draft.end}
          onClose={() => setDraft(null)}
          onSave={(e, options) => addEvent(e, api, options)}
          onEdit={async (e, options) => {
            await updateEvent(e, api, options);
            return true;
          }}
          calendars={calendars}
        />
      )}
      <CalendarWidgetSettingsModal widgetId={calendarWidgetSettingsId} onClose={closeCalendarWidgetSettings} />
    </View>
  );
}
