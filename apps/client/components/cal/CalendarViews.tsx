import { eventEditable, isCalendarTask } from "@musubi/calendar";
import type { DayNumber } from "@musubi/calendar/view";
import { nativeRadii } from "@musubi/design-system";
import type { Event } from "@musubi/types";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useWindowDimensions, View } from "react-native";
import InfinitePager, { type InfinitePagerImperativeApi, type InfinitePagerPageProps } from "react-native-infinite-pager";
import { CalendarExpansionError } from "@/components/calendar/CalendarExpansionError";
import { colors } from "@/constants/theme";
import { useServer } from "@/contexts/ServerContext";
import { useCalendarTasks } from "@/hooks/useCalendarTasks";
import { expandCalendarView } from "@/lib/calendarExpansion";
import { useApi } from "@/services/api";
import { useShownEvents } from "@/services/eventChanges";
import { getLastSync } from "@/services/eventsCache";
import { useCalendarsStore } from "@/store/useCalendarsStore";
import { presentEventDetail } from "@/store/useEventDetailStore";
import { useSettingsStore } from "@/store/useSettingsStore";
import { AgendaPage } from "./AgendaPage";
import { dateAt, dayOf, useNow, weekOf } from "./dates";
import { DayStrip } from "./DayStrip";
import { DayPage } from "./DayView";
import type { DropTarget } from "./drag";
import type { CalendarItems } from "./items";
import type { Draft } from "./layout";
import { MonthPage } from "./MonthView";
import { dropEvent } from "./move";
import { useCalendarText } from "./text";
import { useViewer, type CalendarItemType } from "./viewer";
import { WeekPage, weekLength } from "./WeekView";

export type CalendarView = "day" | "week" | "month" | "agenda";

type Props = {
  /** What lies over the bottom of the screen. */
  bottomInset: number;
  date: Date;
  draft: Draft | null;
  itemTypes: ReadonlySet<CalendarItemType>;
  /** Raised to go to `date` again, even when it is the shown day. */
  jumpKey: number;
  onDateChange: (date: Date) => void;
  onDraftChange: (draft: Draft | null) => void;
  onOpenDay: (date: Date) => void;
  /** Reads events and tasks again. Without it nothing can be pulled down. */
  onRefresh?: () => void;
  profile: ReadonlySet<string> | null;
  refreshing: boolean;
  shown: ReadonlySet<string>;
  view: CalendarView;
};

const monthOf = (day: DayNumber) => { const date = dateAt(day); return date.getFullYear() * 12 + date.getMonth(); };
const monthStart = (month: number) => dayOf(new Date(Math.floor(month / 12), month % 12, 1));

/** How a view is cut into pages. */
function pages(view: CalendarView, weekStartsOn: 0 | 1, days: number, anchor: DayNumber) {
  if (view === "month") return { indexOf: monthOf, startOf: monthStart };
  // Seven days are always a whole week; three begin at the day that was chosen.
  if (view === "week" && days === 7) {
    const zero = weekOf(anchor, weekStartsOn);
    return { indexOf: (day: DayNumber) => Math.floor((day - zero) / 7), startOf: (index: number) => zero + index * 7 };
  }
  return { indexOf: (day: DayNumber) => day - anchor, startOf: (index: number) => anchor + index };
}

/** The days a view shows, first and last. */
export function shownDays(view: CalendarView, date: Date, weekStartsOn: 0 | 1, fontScale: number): { first: Date; last: Date } {
  const day = dayOf(date);
  if (view === "week") {
    const days = weekLength(fontScale), first = days === 7 ? weekOf(day, weekStartsOn) : day;
    return { first: dateAt(first), last: dateAt(first + days - 1) };
  }
  if (view === "month") return { first: dateAt(monthStart(monthOf(day))), last: dateAt(monthStart(monthOf(day) + 1) - 1) };
  return { first: dateAt(day), last: dateAt(day) };
}

/** Months around the shown one that are worked out at once, so that a swipe inside them costs nothing. */
const AROUND = { agenda: 0, day: 1, month: 2, week: 1 } as const;
const AGENDA_MONTHS = 24;

function useItems(view: CalendarView, day: DayNumber, tasks: readonly Event[]): { error: string | null; items: CalendarItems } {
  const events = useShownEvents();
  const [isLoaded, setLoaded] = useState(false);
  useEffect(() => {
    if (isLoaded) return;
    let isCurrent = true;
    void getLastSync().then((at) => { if (isCurrent && at) setLoaded(true); }, () => undefined);
    return () => { isCurrent = false; };
  }, [events, isLoaded]);
  const month = monthOf(day);
  const { error, events: expanded } = useMemo(() => expandCalendarView(
    events, dateAt(monthStart(month - AROUND[view]) - 7), dateAt(monthStart(month + (view === "agenda" ? AGENDA_MONTHS : AROUND[view] + 1)) + 7),
    { consumerTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, includeAllNonRecurring: view === "agenda" },
  ), [events, month, view]);
  const isKnown = isLoaded && !error;
  return { error, items: useMemo(() => ({ events: expanded, known: isKnown, tasks }), [expanded, isKnown, tasks]) };
}

/** Everything under the header of the calendar: one view with its data, moving and details. */
export const CalendarViews = memo(function CalendarViews(props: Props) {
  const { bottomInset, date, draft, itemTypes, jumpKey, onDateChange, onDraftChange, onOpenDay, onRefresh, profile, refreshing, shown, view } = props;
  const { fontScale, width } = useWindowDimensions();
  const api = useApi(), text = useCalendarText(), now = useNow();
  const weekStartsOn = useSettingsStore((state) => state.weekStartsOn) === "sunday" ? 0 : 1;
  const calendars = useCalendarsStore((state) => state.calendars);
  const userID = useServer().authClient.useSession().data?.user.id;
  const { check, detail, items: tasks, open } = useCalendarTasks();
  const day = dayOf(date);
  const { error, items } = useItems(view, day, tasks);
  const viewer = useViewer(shown, profile, itemTypes);
  const events = useShownEvents();

  // Handlers keep their identity, so a page renders again only for its data.
  const live = useRef({ api, calendars, events, onDateChange, onDraftChange, onOpenDay, onRefresh, open, text, userID, viewer });
  useLayoutEffect(() => { live.current = { api, calendars, events, onDateChange, onDraftChange, onOpenDay, onRefresh, open, text, userID, viewer }; });
  const openEvent = useCallback((event: Event) => {
    if (!live.current.open(event)) presentEventDetail(live.current.events, event);
  }, []);
  const canMove = useCallback((event: Event) => !isCalendarTask(event) && eventEditable(event, live.current.calendars, live.current.userID), []);
  const move = useCallback((event: Event, target: NonNullable<DropTarget>) => {
    const { api, events, text, viewer } = live.current;
    void dropEvent(event, target, { api, events, text, timeZone: viewer.timeZone });
  }, []);
  const setDraft = useCallback((next: Draft) => live.current.onDraftChange(next), []);
  const openDay = useCallback((next: DayNumber) => live.current.onOpenDay(dateAt(next)), []);
  const showDay = useCallback((next: DayNumber) => live.current.onDateChange(dateAt(next)), []);
  const canRefresh = !!onRefresh;
  const refresh = useMemo(() => (canRefresh ? () => live.current.onRefresh?.() : undefined), [canRefresh]);

  // The day a held event hangs over is shown in the strip before it is opened.
  const [dragDay, setDragDay] = useState<DayNumber | null>(null);
  const scrollMinutes = useRef<number | null>(null);
  useEffect(() => { scrollMinutes.current = null; }, [jumpKey]);

  const days = view === "week" ? weekLength(fontScale) : 1;
  // Page 0 stays where the view was opened; a far jump opens it anew.
  const [zero, setZero] = useState({ day, view });
  const base = zero.view === view ? zero.day : day;
  const cut = useMemo(() => pages(view, weekStartsOn, days, base), [view, weekStartsOn, days, base]);
  const index = cut.indexOf(day);
  const pager = useRef<InfinitePagerImperativeApi>(null), page = useRef(index);
  const pagerKey = `${view} ${days} ${weekStartsOn} ${base}`;
  const shownKey = useRef(pagerKey);
  useEffect(() => {
    if (zero.view !== view) setZero({ day, view });
    if (shownKey.current !== pagerKey) { shownKey.current = pagerKey; page.current = index; return; }
    if (page.current === index) return;
    const isNext = Math.abs(page.current - index) === 1;
    page.current = index;
    if (isNext) pager.current?.setPage(index, { animated: true });
    else setZero({ day, view });
  }, [index, pagerKey, view]);

  const onPage = useCallback((next: number) => {
    if (next === page.current) return;
    page.current = next;
    live.current.onDateChange(dateAt(cut.startOf(next)));
  }, [cut]);

  const renderPage = useCallback(({ index: at, isActive }: InfinitePagerPageProps) => {
    const first = cut.startOf(at);
    const shared = { bottomInset, items, now, viewer, width };
    if (view === "month") return <MonthPage {...shared} day={first} onDay={openDay} weekStartsOn={weekStartsOn} />;
    // Only the pages it lies on render for each step of a draft.
    const on = draft && dayOf(draft.start) >= first && dayOf(draft.start) < first + days ? draft : null;
    const more = { ...shared, canMove, draft: on, isActive, jumpKey, onCheck: check, onDraft: setDraft, onMove: move, onOpen: openEvent, onRefresh: refresh, refreshing };
    return view === "week" ? <WeekPage {...more} days={days} first={first} onDay={openDay} scrollMinutes={scrollMinutes} />
      : <DayPage {...more} day={first} onDragDay={setDragDay} weekStartsOn={weekStartsOn} />;
  }, [bottomInset, canMove, check, cut, days, draft, items, jumpKey, move, now, openDay, openEvent, refresh, refreshing, setDraft, view, viewer, weekStartsOn, width]);

  const surface = { backgroundColor: colors.surfacePanel, borderTopLeftRadius: nativeRadii.surface, borderTopRightRadius: nativeRadii.surface, flex: 1, overflow: "hidden" as const };
  return (
    <View style={{ flex: 1 }}>
      {error && <CalendarExpansionError message={error} onRetry={onRefresh} refreshing={refreshing} />}
      {view === "day" && <DayStrip day={dragDay ?? day} items={items} now={now} onDay={showDay} viewer={viewer} weekStartsOn={weekStartsOn} />}
      <View style={view === "week" ? { flex: 1 } : surface}>
        {view === "agenda"
          ? <AgendaPage bottomInset={bottomInset} from={day} items={items} jumpKey={jumpKey} now={now} onCheck={check} onOpen={openEvent} onRefresh={refresh} refreshing={refreshing} viewer={viewer} width={width} />
          : <InfinitePager gesturesDisabled={dragDay !== null} initialIndex={index} key={pagerKey} onPageChange={onPage} pageWrapperStyle={{ flex: 1, width }} ref={pager} renderPage={renderPage} style={{ flex: 1 }} />}
      </View>
      {detail}
    </View>
  );
});
