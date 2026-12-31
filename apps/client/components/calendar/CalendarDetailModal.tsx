import { calendarPigment } from "@musubi/design-system";
import { counted } from "@musubi/calendar/text";
import { CalendarCoverageNotice } from "@/components/calendar/CalendarCoverageNotice";
import { expandCalendarView } from "@/lib/calendarExpansion";
import { CalendarExpansionError } from "@/components/calendar/CalendarExpansionError";
import { colors, styles } from "@/constants/theme";
import { type Calendar, type Event } from "@musubi/types";
import { useModalAnimation } from "@/hooks/useModalAnimation";
import { showUnlisted } from "@/lib/changeErrors";
import { addEvent, moveEvent, undoMove, updateEvent, useShownEvents } from "@/services/eventChanges";
import { presentEventDetail } from "@/store/useEventDetailStore";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Text, Pressable, View, useWindowDimensions } from "react-native";
import { ModalPortal as Modal } from "@/components/ui/ModalPortal";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Animated from "react-native-reanimated";
import { eventCalendarOffered, eventEditable, type Mode } from "@musubi/calendar";
import dayjs from "dayjs";
import {
  GestureDetector,
  GestureHandlerRootView,
} from "react-native-gesture-handler";
import { AddEventModal, DOCK_PEEK } from "./AddEventModal";
import {
  Draft,
  DRILL_OPEN_MIN,
  minutesToY,
  Rect,
} from "@/components/cal/layout";
import { CalendarDrillView, useCalendarDrill } from "./CalendarDrillView";
import { CalendarHeader } from "./CalendarHeader";
import { useCalendarsStore } from "@/store/useCalendarsStore";
import { useSettingsStore } from "@/store/useSettingsStore";
import { Feather } from "@expo/vector-icons";
import CalendarSettingsModal from "./CalendarSettingsModal";
import { ProviderOrganizerCreateAction } from "./ProviderOrganizerEditor";
import CreateCalendarModal from "./CreateCalendarModal";
import { useVisibleEvents } from "@/hooks/useVisibleEvents";
import { useApi } from "@/services/api";
import { eventPigment } from "@/lib/eventPigment";
import { useServer } from "@/contexts/ServerContext";
import { warn } from "@/lib/haptics";
import { showToast, ToastHost } from "@/components/ui/Toast";
import { Tap } from "@/components/ui/Tap";
import { UnsavedChanges } from "@/components/UnsavedChanges";

type CalMode = "month" | "week" | "day";

type Props = {
  calendar: Calendar | null;
  visible: boolean;
  onClose: () => void;
  onDelete: (calendar: Calendar) => void;
  onEdit: (event: Calendar) => void;
};

export default function CalendarDetail({
  calendar,
  visible,
  onClose,
  onDelete,
  onEdit,
}: Props) {
  const { height } = useWindowDimensions();
  const calendarSpace = height * 0.8;
  const api = useApi();
  const consumerTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const events = useShownEvents();
  const { calendars, updateCalendar } = useCalendarsStore();
  const { authClient } = useServer();
  const userID = authClient.useSession().data?.user.id;
  // Read the calendar live from the store by id: an edit round-trip (and the SSE
  // calendar_updated frame) returns the bare calendars row without per-user
  // fields, so the copy passed in as a prop can lose `role`. The store merges and
  // keeps role — deriving from it keeps permissions (and name/colour) correct
  // after an in-place edit, instead of showing an owner as locked-out.
  const liveCalendar = useMemo(
    () => calendars.find((c) => c.id === calendar?.id) ?? calendar,
    [calendars, calendar],
  );
  const canEditEvents = !!liveCalendar && eventCalendarOffered(liveCalendar);
  const { weekStartsOn, defaultCalendarView } = useSettingsStore();

  const [calMode, setCalMode] = useState<CalMode>(
    defaultCalendarView === "week" || defaultCalendarView === "day"
      ? defaultCalendarView
      : "month",
  );
  const [base, setBase] = useState(new Date());
  const [anchorDate, setAnchorDate] = useState(new Date());
  // Docked composer, same model as the home tab: no FAB — it peeks in day view
  // (or when there's a draft) and rides drag-to-create.
  const [draft, setDraft] = useState<Draft | null>(null);
  const [dockHidden, setDockHidden] = useState(false); // X hides the sheet until the next draft
  const [newCalendarVisible, setNewCalendarVisible] = useState(false);
  const [calendarSettingsVisible, setCalendarSettingsVisible] = useState(false);
  const [prefilledCalendar, setPreffiledCalendar] = useState<
    Calendar | undefined
  >(undefined);
  const [calendarSettings, setCallendarSettings] = useState<Calendar | null>(
    null,
  );
  const scrollPosRef = useRef(
    Math.max(0, minutesToY(new Date().getHours() * 60 - 60)),
  );
  // drill-in day view keeps its own scroll memory, reset to noon on each open
  const drillScrollPosRef = useRef(minutesToY(DRILL_OPEN_MIN));

  const insets = useSafeAreaInsets();
  // keyboardAware off: the docked composer owns the keyboard lift; without this
  // the detail sheet would ride the keyboard too and both would move.
  const { slideStyle, fadeStyle, gesture, handleClose } = useModalAnimation(
    visible,
    onClose,
    false,
  );

  const {
    drill,
    contentReady: drillContentReady,
    zoom,
    monthTransition,
    drillOpacity,
    openDrill: beginDrill,
    closeDrill: animateDrillClosed,
    resetDrill,
  } = useCalendarDrill(anchorDate);

  const openDrill = useCallback(
    (date: Date, rect: Rect) => {
      setDraft(null);
      setDockHidden(false); // a fresh drill always re-shows the composer, even if X hid it last time
      drillScrollPosRef.current = minutesToY(DRILL_OPEN_MIN); // day view always opens at this time
      beginDrill(date, rect);
      setAnchorDate(date);
    },
    [beginDrill],
  );

  useEffect(() => {
    if (!visible) resetDrill(() => setDraft(null)); // sheet dismissed mid-drill
  }, [visible, resetDrill]);

  const closeDrill = useCallback(() => {
    const sourceHeaderDate = drill?.sourceHeaderDate;
    animateDrillClosed(() => {
      setDraft(null);
      if (sourceHeaderDate) setAnchorDate(sourceHeaderDate);
    });
  }, [animateDrillClosed, drill]);

  const switchMode = (mode: Mode) => {
    if (mode !== "month" && mode !== "week" && mode !== "day") return;
    setDraft(null);
    if (drill) {
      if (mode === "month") {
        closeDrill();
        return;
      }
      resetDrill();
    }
    setBase(anchorDate);
    setCalMode(mode);
  };

  const onTodayPress = () => {
    const now = new Date();
    resetDrill();
    setBase(now);
    setAnchorDate(now);
  };

  const handlerCalendarEdit = (calendar: Calendar) => {
    setCalendarSettingsVisible(false);
    setPreffiledCalendar(calendar);
    setNewCalendarVisible(true);
  };

  const handlerCalendarRemove = async (calendar: Calendar) => {
    onDelete(calendar);
    onClose();
  };

  // Store write — the global host renders the modal; it stacks above this one.
  const openEventDetail = useCallback(
    (event: Event) => presentEventDetail(events, event),
    [events],
  );

  const openCalendarSettings = (calendar: Calendar) => {
    setCallendarSettings(calendar);
    setCalendarSettingsVisible(true);
  };

  // Tap/drag on an empty slot → straight into the event form with that range.
  const handleDraftChange = useCallback(
    (d: Draft | null) => {
      if (!canEditEvents) return;
      setDraft(d);
      setDockHidden(false);
    },
    [canEditEvents],
  );

  const canMoveEvent = useCallback(
    (e: Event) => !e.recurrence && eventEditable(e, calendars, userID),
    [calendars, userID],
  );
  const onMoveEvent = useCallback(
    (ev: Event, dayDelta: number, minDelta: number) => {
      const shift = (d: Date) => {
        const n = new Date(d);
        n.setDate(n.getDate() + dayDelta);
        n.setMinutes(n.getMinutes() + minDelta);
        return n;
      };
      void moveEvent(ev, shift(ev.start), shift(ev.end), api)
        .then((saved) => {
          showToast({
            message: `“${ev.title || "Event"}” moved`,
            actionLabel: "Undo",
            onAction: () => {
              void undoMove(saved, ev, api).catch(showUnlisted("Move could not be undone."));
            },
          });
        })
        .catch((err) => {
          warn();
          showUnlisted("Event could not be moved.")(err);
        });
    },
    [api],
  );

  const calendarById = useMemo(
    () => new Map(calendars.map((c) => [c.id, c])),
    [calendars],
  );
  const eventPigmentOf = useCallback(
    (e: Event) => eventPigment(e, calendarById),
    [calendarById],
  );

  const activeCal = useMemo(
    () => (calendar ? new Set<string>([calendar.id]) : new Set<string>()),
    [calendar],
  );
  const { visibleEvents } = useVisibleEvents(events, activeCal);
  const anchorMonth = dayjs(anchorDate).startOf("month").valueOf();

  const [rangeStart, rangeEnd] = useMemo(() => {
    const d = dayjs(anchorDate);
    const span = calMode === "month" ? 2 : 1;
    return [
      d.subtract(span, "month").startOf("month").toDate(),
      d.add(span, "month").endOf("month").toDate(),
    ] as [Date, Date];
  }, [calMode, anchorMonth]);

  const expansion = useMemo(
    () =>
      expandCalendarView(visibleEvents, rangeStart, rangeEnd, { consumerTimeZone }),
    [visibleEvents, rangeStart, rangeEnd, consumerTimeZone],
  );

  const onPageChange = useCallback((date: Date) => setAnchorDate(date), []);

  // Dock model mirrors app/(tabs)/index.tsx: mounted in day/week (or a drill),
  // and it peeks when there's a draft, in day view, or during a drill — no FAB.
  // Gated on canEditEvents so a viewer never gets a composer.
  const dockVisible = canEditEvents && (calMode !== "month" || !!drill);
  const dockPeeking =
    !!draft || ((calMode === "day" || !!drill) && !dockHidden);

  return (
    <Modal
      visible={visible}
      onRequestClose={() => (drill ? closeDrill() : handleClose())}
      animationType="none"
      transparent={true}
      statusBarTranslucent={true}
    >
      <GestureHandlerRootView style={{ flex: 1 }}>
        <Animated.View style={[styles.modalOverlay, fadeStyle]}>
          <Pressable
            style={{ flex: 1 }}
            onPress={handleClose}
            accessible={false}
          />
        </Animated.View>

          <Animated.View
            style={[
              styles.modalSheet,
              { maxHeight: "95%" },
              fadeStyle,
              slideStyle,
            ]}
          >
            <GestureDetector gesture={gesture}>
              <View collapsable={false}>
            <View style={styles.modalHandle} />
            <View style={styles.modalTitleRow}>
              <View style={styles.calendarCircle}>
                <View
                  style={[
                    styles.calendarCircleInner,
                    liveCalendar && { backgroundColor: calendarPigment(liveCalendar.color).color },
                  ]}
                />
              </View>
              <View style={{ flex: 1 }}>
                <Text style={styles.modalTitle}>{liveCalendar?.name}</Text>
                <Text style={{ color: colors.textSecondary, fontSize: 12 }}>
                  {counted(liveCalendar?.members.length ?? 0, "member")} ·{" "}
                  {counted(visibleEvents.length, "event")}
                </Text>
              </View>
              <View style={{ flexDirection: "row", alignItems: "center" }}>
              {visible && liveCalendar && ["google", "caldav", "microsoft"].includes(liveCalendar.provider ?? "") && liveCalendar.role === "owner" ? <ProviderOrganizerCreateAction key={liveCalendar.id} calendarID={liveCalendar.id} color={liveCalendar.color} /> : null}
              <Tap
                accessibilityLabel="Calendar settings"
                style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
                onPress={() => openCalendarSettings(liveCalendar!)}
              >
                <Feather name="settings" size={24} color={colors.textSecondary} />
              </Tap>
              </View>
            </View>
              </View>
            </GestureDetector>
            {/* Above the grid: the docked composer has the bottom of this window. */}
            <UnsavedChanges inline onLeave={() => handleClose()} />
            <View style={{ flexShrink: 1, height: calendarSpace }}>
              <CalendarHeader
                anchorDate={anchorDate}
                calMode={drill ? "day" : calMode}
                onModeChange={switchMode}
                onBackToMonth={drill ? closeDrill : undefined}
                drillSourceDate={drill?.sourceHeaderDate}
                drillProgress={monthTransition}
                onTodayPress={onTodayPress}
              />
              <CalendarCoverageNotice calendars={calendar ? [calendar] : []} />
              {expansion.error && <CalendarExpansionError message={expansion.error} />}
              <CalendarDrillView
                calMode={calMode}
                base={base}
                events={expansion.events}
                weekStartsOn={weekStartsOn === "sunday" ? 0 : 1}
                eventPigmentOf={eventPigmentOf}
                onDayPress={openDrill}
                onPageChange={onPageChange}
                onPressEvent={openEventDetail}
                draft={draft}
                onDraftChange={handleDraftChange}
                canMoveEvent={canMoveEvent}
                onMoveEvent={onMoveEvent}
                scrollPosRef={scrollPosRef}
                drillScrollPosRef={drillScrollPosRef}
                bottomPad={dockPeeking ? DOCK_PEEK + 14 : insets.bottom + 20}
                drillBottomPad={
                  dockHidden && !draft ? insets.bottom + 20 : DOCK_PEEK + 14
                }
                drill={drill}
                drillContentReady={drillContentReady}
                zoom={zoom}
                monthTransition={monthTransition}
                drillOpacity={drillOpacity}
                backgroundColor={colors.surfacePanel}
              />
            </View>
          </Animated.View>

        {/* Docked composer — no FAB. Peeks in day view / with a draft, same
            model as the home tab. No tab bar in this modal, so the keyboard
            inset is the safe area. Lives inside this GestureHandlerRootView
            (the app-root one is occluded by the native Modal). */}
        {dockVisible && (
          <AddEventModal
            docked
            visible
            peekVisible={dockPeeking}
            dockRevealProgress={drill ? monthTransition : undefined}
            dockBottomInset={insets.bottom}
            anchor={anchorDate}
            startingDate={draft?.start}
            endingDate={draft?.end}
            onClose={() => {
              setDraft(null);
              setDockHidden(true);
            }}
            onSave={(e, options) => addEvent(e, api, options)}
            onEdit={async (e, options) => {
              await updateEvent(e, api, options);
              return true;
            }}
            calendars={calendars}
          />
        )}
      </GestureHandlerRootView>
      <CalendarSettingsModal
        calendar={calendarSettings}
        visible={calendarSettingsVisible}
        onClose={() => setCalendarSettingsVisible(false)}
        onDelete={(cal: Calendar) => handlerCalendarRemove(cal)}
        onEdit={(cal) => handlerCalendarEdit(cal)}
        onLeave={() => handleClose()}
      />
      <CreateCalendarModal
        calendar={prefilledCalendar}
        visible={newCalendarVisible}
        onClose={() => setNewCalendarVisible(false)}
        onCreate={async () => {}} // Keep empty... should not create new calendars ever...
        onEdit={async (cal) => {
          await updateCalendar(cal, api);
          onEdit(cal);
        }}
      />
      {/* own host: the root one is occluded by this native Modal */}
      <ToastHost />
    </Modal>
  );
}
