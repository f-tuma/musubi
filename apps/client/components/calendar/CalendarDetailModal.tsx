import { calendarPigment } from "@musubi/design-system";
import { counted } from "@musubi/calendar/text";
import { CalendarCoverageNotice } from "@/components/calendar/CalendarCoverageNotice";
import { CalendarViews, type CalendarView } from "@/components/cal/CalendarViews";
import { colors, styles } from "@/constants/theme";
import { type Calendar } from "@musubi/types";
import { useModalAnimation } from "@/hooks/useModalAnimation";
import { addEvent, updateEvent, useShownEvents } from "@/services/eventChanges";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Text, Pressable, View, useWindowDimensions } from "react-native";
import { ModalPortal as Modal } from "@/components/ui/ModalPortal";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Animated, { useSharedValue } from "react-native-reanimated";
import { eventCalendarOffered } from "@musubi/calendar";
import {
  GestureDetector,
  GestureHandlerRootView,
} from "react-native-gesture-handler";
import { AddEventModal, DOCK_PEEK } from "./AddEventModal";
import type { Draft } from "@/components/cal/layout";
import { CalendarHeader } from "./CalendarHeader";
import { useCalendarsStore } from "@/store/useCalendarsStore";
import { useSettingsStore } from "@/store/useSettingsStore";
import { Feather } from "@expo/vector-icons";
import CalendarSettingsModal from "./CalendarSettingsModal";
import { ProviderOrganizerCreateAction } from "./ProviderOrganizerEditor";
import CreateCalendarModal from "./CreateCalendarModal";
import { useVisibleEvents } from "@/hooks/useVisibleEvents";
import { useApi } from "@/services/api";
import { ToastHost } from "@/components/ui/Toast";
import { Tap } from "@/components/ui/Tap";
import { UnsavedChanges } from "@/components/UnsavedChanges";

const ITEM_TYPES = new Set(["events", "tasks", "meetings"] as const);
const viewOf = (stored: string): CalendarView => stored === "week" || stored === "day" || stored === "month" ? stored : "agenda";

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
  const events = useShownEvents();
  const { calendars, updateCalendar } = useCalendarsStore();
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
  const { defaultCalendarView } = useSettingsStore();

  const [view, setView] = useState<CalendarView>(viewOf(defaultCalendarView));
  const [date, setDate] = useState(new Date());
  const [jumpKey, setJumpKey] = useState(0);
  /** The day came from a month, so Back returns there. */
  const [fromMonth, setFromMonth] = useState(false);
  // The docked composer rides the drawn draft, as on the calendar tab.
  const [draft, setDraft] = useState<Draft | null>(null);
  const [newCalendarVisible, setNewCalendarVisible] = useState(false);
  const [calendarSettingsVisible, setCalendarSettingsVisible] = useState(false);
  const [prefilledCalendar, setPreffiledCalendar] = useState<
    Calendar | undefined
  >(undefined);
  const [calendarSettings, setCallendarSettings] = useState<Calendar | null>(
    null,
  );
  const insets = useSafeAreaInsets();
  // keyboardAware off: the docked composer owns the keyboard lift; without this
  // the detail sheet would ride the keyboard too and both would move.
  const { slideStyle, fadeStyle, gesture, handleClose } = useModalAnimation(
    visible,
    onClose,
    false,
  );

  const drill = useSharedValue(0);
  useEffect(() => { drill.set(fromMonth ? 1 : 0); }, [drill, fromMonth]);
  useEffect(() => { if (!visible) setDraft(null); }, [visible]);
  const goTo = useCallback((target: Date) => { setDraft(null); setDate(target); setJumpKey((key) => key + 1); }, []);
  const changeView = (next: CalendarView) => {
    setDraft(null);
    setFromMonth(false);
    setView(next);
    setJumpKey((key) => key + 1);
  };
  const openDay = (day: Date) => {
    setFromMonth(view === "month");
    setView("day");
    goTo(day);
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

  const openCalendarSettings = (calendar: Calendar) => {
    setCallendarSettings(calendar);
    setCalendarSettingsVisible(true);
  };

  const handleDraftChange = (next: Draft | null) => { if (canEditEvents) setDraft(next); };

  const activeCal = useMemo(
    () => (calendar ? new Set<string>([calendar.id]) : new Set<string>()),
    [calendar],
  );
  const { visibleEvents } = useVisibleEvents(events, activeCal);
  return (
    <Modal
      visible={visible}
      onRequestClose={() => (fromMonth ? changeView("month") : handleClose())}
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
                anchorDate={date}
                calMode={view === "agenda" ? "schedule" : view}
                drillProgress={drill}
                onAgenda={() => changeView("agenda")}
                onBackToMonth={fromMonth ? () => changeView("month") : undefined}
                onModeChange={(mode) => changeView(viewOf(mode))}
                onTodayPress={() => goTo(new Date())}
              />
              <CalendarCoverageNotice calendars={calendar ? [calendar] : []} />
              <CalendarViews
                bottomInset={draft ? DOCK_PEEK : insets.bottom}
                date={date}
                draft={draft}
                itemTypes={ITEM_TYPES}
                jumpKey={jumpKey}
                onDateChange={setDate}
                onDraftChange={handleDraftChange}
                onOpenDay={openDay}
                profile={null}
                refreshing={false}
                shown={activeCal}
                view={view}
              />
            </View>
          </Animated.View>

        {/* No tab bar in this modal, so the keyboard inset is the safe area.
            Lives inside this GestureHandlerRootView (the app-root one is
            occluded by the native Modal). */}
        {draft && (
          <AddEventModal
            docked
            visible
            peekVisible
            dockBottomInset={insets.bottom}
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
