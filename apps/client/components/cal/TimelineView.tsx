import { nativeRadii } from "@musubi/design-system";
import type { EventPigment } from "@/lib/eventPigment";
import { useWaits, waitingLabel, WaitingMark } from "@/components/WaitingMark";
import { TaskStatusIcon } from "@/components/tasks/TaskStatusIcon";
import { isCalendarTask } from "@musubi/calendar";
import { Event } from "@musubi/types";
import { Feather } from "@expo/vector-icons";
import { colors, fonts, nativeShadow } from "@/constants/theme";
import { Tap } from "@/components/ui/Tap";
import { tap as tapHaptic, thump } from "@/lib/haptics";
import dayjs from "dayjs";
import { memo, MutableRefObject, useEffect, useMemo, useRef, useState } from "react";
import { Text, View } from "react-native";
import InfinitePager from "react-native-infinite-pager";
import { Gesture, GestureDetector, ScrollView } from "react-native-gesture-handler";
import Animated, {
  runOnJS, scrollTo, SharedValue, useAnimatedReaction, useAnimatedRef, useAnimatedStyle, useSharedValue, withSpring, withTiming,
} from "react-native-reanimated";
import {
  addDays,
  bucketEventsByDay as bucketByDay,
  dayKey,
  getAllDaySpans as allDaySpans,
  getDaySegments as daySegments,
  isSameDay,
  startOfWeek,
} from "@musubi/calendar/layout";
import {
  CASCADE_MAX_LEVELS, CASCADE_OFFSET, clamp, Draft,
  GHOST_DAY_RIGHT_INSET, GHOST_LEFT_INSET, GHOST_WEEK_RIGHT_INSET,
  GRAB_DOT_HIT, GRAB_SCALE, GRAB_SPRING, GUTTER, HOLD_CREATE_MS, HOLD_GRAB_MS,
  HOUR_H, SNAP_DRAG_MIN, SNAP_TAP_MIN, ZOOM_HOUR_MAX, ZOOM_HOUR_MIN,
} from "./layout";
import { useSettingsStore } from "@/store/useSettingsStore";
import { formatTime, TimeFormat } from "@/lib/datetimeFormat";

// Outside the component: the animated style reads it on the UI thread.
const LIFTED = nativeShadow("lifted");

// The day/week timeline. Read this first if you're new to the calendar:
//
// • Layout is minutes → pixels via `hourH` (pixels per hour), a SHARED VALUE so
//   a pinch rescales the whole timeline on the UI thread with no re-render.
//   Everything vertical — hour lines, now-indicator, event blocks — derives
//   its top/height from it. Geometry helpers + tuning live in `layout.ts`.
// • Three gesture layers, from back to front: the grid overlay (drag-to-create
//   the draft "ghost"), the event blocks (tap = open, hold = move), and the
//   ghost itself (corner dots resize, middle moves). Pinch-to-zoom sits on the
//   OUTER page view so it never steals single-finger scroll or taps.
// • Positions live in shared values, never React layout — see the "flicker-free
//   drop" note on TimelineEventBlock for why.
//
// InfinitePager pages the view; one <TimelinePage> renders per visible page.

const ALLDAY_LANES = 3;  // all-day strip shows up to this many bar rows
const ALLDAY_LANE_H = 22;
const GHOST_SETTLE_MS = 120; // ghost eases onto the snapped grid on release
const SNAP_STEP_MS = 70;     // ghost clicks between 15-min steps as you drag

type Props = {
  mode: "day" | "week";
  base: Date;                        // page 0 anchor (the day / any date in the week)
  events: Event[];                   // expanded + visibility-filtered, sorted by start
  weekStartsOn: 0 | 1;
  eventPigmentOf: (e: Event) => EventPigment;
  onPressEvent: (e: Event) => void;
  draft: Draft | null;
  onDraftChange: (d: Draft) => void;
  /** Can this event be picked up and moved? (edit rights + not recurring) */
  canMoveEvent: (e: Event) => boolean;
  /** Hold-drag on an event committed: shift by whole days + snapped minutes. */
  onMoveEvent: (e: Event, dayDelta: number, minDelta: number) => void;
  onPageChange: (start: Date) => void;
  scrollPosRef: MutableRefObject<number>;  // shared so swiped-in pages keep the scroll position
  bottomPad: number;                 // room for the docked composer peek
  /** Active page has measured and applied its initial scroll position. */
  onReady?: () => void;
  /** An external preview hides mount/scroll settling and owns the reveal. */
  coveredByTransition?: boolean;
};

export function TimelineView({
  mode, base, events, weekStartsOn, eventPigmentOf, onPressEvent,
  draft, onDraftChange, canMoveEvent, onMoveEvent, onPageChange, scrollPosRef,
  bottomPad, onReady, coveredByTransition = false,
}: Props) {
  const [width, setWidth] = useState(0);
  const byDay = useMemo(() => bucketByDay(events), [events]);
  const weekBase = useMemo(() => startOfWeek(base, weekStartsOn), [base, weekStartsOn]);
  // Pixels per hour, pinch-zoomable. Lives here so it survives page swipes and
  // is shared by every buffered page; all vertical geometry derives from it on
  // the UI thread (no re-render on zoom → smooth, crisp, no flash).
  const hourH = useSharedValue(HOUR_H);

  const pageStart = (index: number) =>
    mode === "week" ? addDays(weekBase, index * 7) : addDays(base, index);

  return (
    <View style={{ flex: 1 }} onLayout={e => setWidth(e.nativeEvent.layout.width)}>
      {width > 0 && (
        <InfinitePager
          renderPage={({ index, isActive }) => (
            <TimelinePage
              isActive={isActive}
              days={mode === "week"
                ? Array.from({ length: 7 }, (_, i) => addDays(pageStart(index), i))
                : [pageStart(index)]}
              width={width}
              events={events}
              byDay={byDay}
              hourH={hourH}
              eventPigmentOf={eventPigmentOf}
              onPressEvent={onPressEvent}
              draft={draft}
              onDraftChange={onDraftChange}
              canMoveEvent={canMoveEvent}
              onMoveEvent={onMoveEvent}
              scrollPosRef={scrollPosRef}
              bottomPad={bottomPad}
              onReady={onReady}
              coveredByTransition={coveredByTransition}
            />
          )}
          onPageChange={p => onPageChange(pageStart(p))}
          style={{ flex: 1 }}
          pageWrapperStyle={{ flex: 1 }}
        />
      )}
    </View>
  );
}

type PageProps = {
  isActive: boolean;
  days: Date[];
  width: number;
  events: Event[];
  byDay: Map<string, Event[]>;
  hourH: SharedValue<number>;
  eventPigmentOf: (e: Event) => EventPigment;
  onPressEvent: (e: Event) => void;
  draft: Draft | null;
  onDraftChange: (d: Draft) => void;
  canMoveEvent: (e: Event) => boolean;
  onMoveEvent: (e: Event, dayDelta: number, minDelta: number) => void;
  scrollPosRef: MutableRefObject<number>;
  bottomPad: number;
  onReady?: () => void;
  coveredByTransition: boolean;
};

function TimelinePage({
  isActive, days, width, events, byDay, hourH, eventPigmentOf, onPressEvent, draft,
  onDraftChange, canMoveEvent, onMoveEvent, scrollPosRef, bottomPad, onReady,
  coveredByTransition,
}: PageProps) {
  const colW = (width - GUTTER) / days.length;
  const ghostRightInset = days.length === 1 ? GHOST_DAY_RIGHT_INSET : GHOST_WEEK_RIGHT_INSET;
  const ghostWidth = colW - GHOST_LEFT_INSET - ghostRightInset;
  const [now, setNow] = useState(() => new Date());
  const scrollRef = useAnimatedRef<Animated.ScrollView>();
  const scrollY = useSharedValue(0); // live scroll offset — pinch anchors to it
  const hasToday = days.some(d => isSameDay(d, now));
  const waits = useWaits();
  const timeFormat = useSettingsStore((s) => s.timeFormat);

  // minutes ⇄ pixels at the CURRENT zoom (reads the live hour height)
  const m2y = (m: number) => (m / 60) * hourH.get();
  const y2min = (y: number, snap: number) =>
    clamp(Math.round((y / hourH.get()) * 60 / snap) * snap, 0, 24 * 60 - snap);

  // Content stays invisible until the initial scroll is applied, then reveals —
  // so the mount→scroll settle is never seen (no top → target flash on open),
  // without forcing a synchronous full-height layout the way contentOffset does.
  const contentOpacity = useSharedValue(coveredByTransition ? 1 : 0);
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      scrollRef.current?.scrollTo({ y: scrollPosRef.current, animated: false });
      // A drill preview already hides this settling phase. Keeping the real
      // grid fully opaque avoids multiplying its fade with the parent
      // preview→timeline cross-fade (that product caused a one-frame dim flash).
      if (!coveredByTransition) contentOpacity.set(withTiming(1, { duration: 100 }));
    });
    return () => cancelAnimationFrame(frame);
  }, []);

  // The transition preview remains fully visible until the active page has
  // measured and the scroll effect above has been queued. Reporting on the
  // next frame avoids cross-fading to the timeline's temporary top-of-day
  // position, which read as a flash on iOS.
  const didReportReady = useRef(false);
  useEffect(() => {
    if (!isActive || didReportReady.current) return;
    let readyFrame: number | null = null;
    const settleFrame = requestAnimationFrame(() => {
      // Scroll was queued by the preceding effect in this frame. Wait one more
      // complete frame so Fabric has committed the target offset before the
      // external preview starts revealing this tree.
      readyFrame = requestAnimationFrame(() => {
        didReportReady.current = true;
        onReady?.();
      });
    });
    return () => {
      cancelAnimationFrame(settleFrame);
      if (readyFrame !== null) cancelAnimationFrame(readyFrame);
    };
  }, [isActive, onReady]);

  useEffect(() => {
    if (!hasToday) return;
    const t = setInterval(() => setNow(new Date()), 60_000);
    return () => clearInterval(t);
  }, [hasToday]);

  // bottom pad follows the docked sheet — ease its changes so showing/hiding
  // the sheet doesn't make the scroll content jump
  const padSV = useSharedValue(bottomPad);
  useEffect(() => { padSV.set(withTiming(bottomPad, { duration: 200 })); }, [bottomPad]);
  const contentStyle = useAnimatedStyle(() => ({ height: 24 * hourH.get() + padSV.get() + 12, opacity: contentOpacity.get() }));
  const gridOverlayStyle = useAnimatedStyle(() => ({ height: 24 * hourH.get() }));

  const segmentsByDay = useMemo(
    () => days.map(d => daySegments(byDay.get(dayKey(d)) ?? [], d)),
    [days, byDay],
  );

  // Buffered (offscreen) pages defer their event blocks until interactions
  // settle — a mode switch mounts ONE page's blocks up front, not three.
  const [blocksReady, setBlocksReady] = useState(isActive);
  useEffect(() => {
    if (blocksReady) return;
    if (isActive) { setBlocksReady(true); return; }
    const id = requestIdleCallback(() => setBlocksReady(true));
    return () => cancelIdleCallback(id);
  }, [isActive, blocksReady]);
  // continuous bars across days, not per-day chips
  const spans = useMemo(() => allDaySpans(events, days), [events, days]);
  const visibleSpans = spans.filter(sp => sp.lane < ALLDAY_LANES);
  const hiddenSpans = spans.length - visibleSpans.length;
  const laneCount = Math.min(Math.max(...spans.map(sp => sp.lane + 1), 0), ALLDAY_LANES);
  const hasAllDay = spans.length > 0;

  // Gestures read everything through `live` so their useMemo deps stay empty —
  // recreating a gesture mid-drag (draft updates re-render the page every snap
  // step) would rebind the detector under an active pan.
  const live = useRef({ days, colW, draft });
  live.current = { days, colW, draft };

  const atMinutes = (dayIdx: number, mins: number) => {
    const { days } = live.current;
    const d = new Date(days[clamp(dayIdx, 0, days.length - 1)]);
    d.setHours(0, mins, 0, 0);
    return d;
  };

  // Drag-to-create on empty grid: hold, then drag vertically to set the range
  // (15 min snap). Tap an empty slot for a quick 1h draft (30 min snap).
  // Coordinates are relative to the grid overlay spanning the full scroll content.
  const dragAnchor = useRef({ day: 0, min: 0 });
  const lastSnap = useRef("");
  const handleTap = (x: number, y: number) => {
    const day = Math.floor(x / live.current.colW);
    const min = y2min(y - 30, SNAP_TAP_MIN); // center the block on the finger
    tapHaptic();
    onDraftChange({ start: atMinutes(day, min), end: atMinutes(day, min + 60) });
  };
  const handleDragStart = (x: number, y: number) => {
    const day = Math.floor(x / live.current.colW);
    const min = y2min(y, SNAP_DRAG_MIN);
    dragAnchor.current = { day, min };
    lastSnap.current = `${day}:${min}:${min}`;
    gestureActive.current = true;
    gDay.set(day);
    gStartMin.set(min);
    gDurMin.set(60);
    thump();
    onDraftChange({ start: atMinutes(day, min), end: atMinutes(day, min + 60) });
  };
  // The ghost snaps to 15-min steps and HOLDS there until the finger crosses
  // toward the next step — visual and draft move together, one click at a time.
  const handleDragMove = (y: number) => {
    const { day, min } = dragAnchor.current;
    const cur = y2min(y, SNAP_DRAG_MIN);
    const key = `${day}:${min}:${cur}`;
    if (key === lastSnap.current) return;
    lastSnap.current = key;
    const sMin = cur < min ? cur : min;
    const eMin = cur > min ? Math.max(cur, min + 15) : min + 60;
    gStartMin.set(withTiming(sMin, { duration: SNAP_STEP_MS }));
    gDurMin.set(withTiming(eMin - sMin, { duration: SNAP_STEP_MS }));
    onDraftChange({ start: atMinutes(day, sMin), end: atMinutes(day, eMin) });
  };
  // "lifted" scale on the ghost while a hold-drag is active — visible feedback
  // that editing kicked in after the long press
  const grabbing = useSharedValue(1);
  const grabStyle = useAnimatedStyle(() => ({ transform: [{ scale: grabbing.get() }] }));

  // Ghost geometry lives in shared values and clicks between 15-min steps in
  // lock-step with the draft times — a short withTiming per step gives the
  // "snap and hold" feel without routing every frame through React state.
  const gDay = useSharedValue(0);
  // Geometry in MINUTES, not pixels: the pixel top/height are derived in
  // ghostStyle from hourH, so the ghost scales with pinch-zoom exactly like the
  // event blocks. Storing frozen pixels here made the ghost drift while zooming.
  const gStartMin = useSharedValue(0); // start, minutes from midnight
  const gDurMin = useSharedValue(60);  // duration, minutes
  const gestureActive = useRef(false);
  const ghostStyle = useAnimatedStyle(() => ({
    left: GUTTER + gDay.get() * colW + GHOST_LEFT_INSET,
    top: (gStartMin.get() / 60) * hourH.get(),
    height: Math.max((gDurMin.get() / 60) * hourH.get(), 18),
  }));

  const syncGhostToDraft = (animated: boolean) => {
    const d = live.current.draft;
    if (!d) return;
    const dayIdx = Math.max(live.current.days.findIndex(x => isSameDay(x, d.start)), 0);
    const startMin = d.start.getHours() * 60 + d.start.getMinutes();
    const durMin = (d.end.getTime() - d.start.getTime()) / 60000;
    gDay.set(animated ? withTiming(dayIdx, { duration: GHOST_SETTLE_MS }) : dayIdx);
    gStartMin.set(animated ? withTiming(startMin, { duration: GHOST_SETTLE_MS }) : startMin);
    gDurMin.set(animated ? withTiming(durMin, { duration: GHOST_SETTLE_MS }) : durMin);
  };
  // tap-created (or externally changed) drafts position the ghost from state;
  // during an active drag the gesture owns the visuals
  useEffect(() => { if (!gestureActive.current) syncGhostToDraft(false); }, [draft]);

  const finishDrag = () => {
    gestureActive.current = false;
    syncGhostToDraft(true); // settle onto the snapped grid
  };

  const gridGesture = useMemo(() => Gesture.Race(
    Gesture.Pan()
      .activateAfterLongPress(HOLD_CREATE_MS)
      .onStart(e => {
        grabbing.set(withSpring(GRAB_SCALE, GRAB_SPRING));
        runOnJS(handleDragStart)(e.x, e.y);
      })
      .onUpdate(e => { runOnJS(handleDragMove)(e.y); })
      .onFinalize(() => {
        grabbing.set(withSpring(1, GRAB_SPRING));
        runOnJS(finishDrag)();
      }),
    Gesture.Tap()
      .maxDuration(250)
      .onEnd((e, success) => { if (success) runOnJS(handleTap)(e.x, e.y); }),
  ), []);

  // Draft manipulation, Google style: grab a corner DOT to resize that edge
  // (top-left = start, bottom-right = end), anywhere else to move the whole
  // block (vertically in time, horizontally across days). Resize is gated to a
  // tight box on each dot so the rest of the ghost always moves.
  const grab = useRef<{ mode: "start" | "end" | "move"; day: number; startMin: number; endMin: number } | null>(null);
  const grabStart = (x: number, y: number) => {
    const { draft, days, colW } = live.current;
    if (!draft) return;
    const startMin = draft.start.getHours() * 60 + draft.start.getMinutes();
    const endMin = startMin + (draft.end.getTime() - draft.start.getTime()) / 60000;
    const h = m2y(endMin - startMin);
    const rightInset = days.length === 1 ? GHOST_DAY_RIGHT_INSET : GHOST_WEEK_RIGHT_INSET;
    const w = colW - GHOST_LEFT_INSET - rightInset;
    // Finger-sized corner zones, but never so big that a short/narrow ghost
    // loses its movable middle — cap by the ghost's own size.
    const hitY = Math.min(GRAB_DOT_HIT, Math.max(h / 3, 16));
    const hitX = Math.min(GRAB_DOT_HIT, w / 2);
    const mode = x <= hitX && y <= hitY ? "start"
      : x >= w - hitX && y >= h - hitY ? "end"
        : "move";
    const day = Math.max(days.findIndex(d => isSameDay(d, draft.start)), 0);
    grab.current = { mode, day, startMin, endMin };
    lastSnap.current = "";
    gestureActive.current = true;
    thump(); // "lifted" — the block is yours now
  };
  // Snapped + deduped: the ghost holds each 15-min step until the finger crosses
  // toward the next one, visual and draft together (same as create).
  const grabMove = (tx: number, ty: number) => {
    const g = grab.current;
    if (!g) return;
    const dMin = Math.round((ty / hourH.get()) * 60 / SNAP_DRAG_MIN) * SNAP_DRAG_MIN;
    const dDay = Math.round(tx / live.current.colW);
    const key = `${g.mode}:${dMin}:${dDay}`;
    if (key === lastSnap.current) return;
    lastSnap.current = key;
    if (g.mode === "start") {
      const s = clamp(g.startMin + dMin, 0, g.endMin - 15);
      gStartMin.set(withTiming(s, { duration: SNAP_STEP_MS }));
      gDurMin.set(withTiming(g.endMin - s, { duration: SNAP_STEP_MS }));
      onDraftChange({ start: atMinutes(g.day, s), end: atMinutes(g.day, g.endMin) });
    } else if (g.mode === "end") {
      const en = clamp(g.endMin + dMin, g.startMin + 15, 24 * 60);
      gDurMin.set(withTiming(en - g.startMin, { duration: SNAP_STEP_MS }));
      onDraftChange({ start: atMinutes(g.day, g.startMin), end: atMinutes(g.day, en) });
    } else {
      const dur = g.endMin - g.startMin;
      const day = clamp(g.day + dDay, 0, live.current.days.length - 1);
      const s = clamp(g.startMin + dMin, 0, 24 * 60 - dur);
      gStartMin.set(withTiming(s, { duration: SNAP_STEP_MS }));
      gDurMin.set(withTiming(dur, { duration: SNAP_STEP_MS }));
      if (day !== gDay.get()) gDay.set(withTiming(day, { duration: 80 }));
      onDraftChange({ start: atMinutes(day, s), end: atMinutes(day, s + dur) });
    }
  };
  // Short hold to grab — an immediate pan loses the race against the native
  // scroll (vertical movement starts the scroll and cancels us). Holding still
  // for a beat means the scroll never activates; a quick flick still scrolls.
  const draftGesture = useMemo(() => Gesture.Pan()
    // The resize dots protrude past the ghost's edges (top/bottom: -6) — without
    // hitSlop a grab starting just outside the box never reaches the gesture.
    .hitSlop({ top: 12, bottom: 12 })
    .activateAfterLongPress(HOLD_GRAB_MS)
    .onStart(e => {
      grabbing.set(withSpring(GRAB_SCALE, GRAB_SPRING));
      runOnJS(grabStart)(e.x, e.y);
    })
    .onUpdate(e => { runOnJS(grabMove)(e.translationX, e.translationY); })
    .onFinalize(() => {
      grabbing.set(withSpring(1, GRAB_SPRING));
      runOnJS(finishDrag)();
    }),
  []);

  // Pinch to zoom the hour height. Pure UI-thread: updates hourH.value, which
  // every derived style/reaction reads — no React re-render while pinching.
  // Focal correction: the content point under the fingers at pinch start stays
  // put — its content-Y scales with the hour height, so we scroll to keep it at
  // the same viewport-Y (focalY is viewport-relative since the detector wraps
  // the ScrollView). Moving the fingers pans too.
  const zoomBase = useSharedValue(HOUR_H);
  const focalContentY = useSharedValue(0); // content-space y under the fingers at start
  const vFocal = useSharedValue(0);        // that finger's y within the scroll viewport
  const scrollTopSV = useSharedValue(0);   // ScrollView's top offset inside the page
  // Pinch lives on the OUTER page view and is declared simultaneous with the
  // ScrollView's gesture — so single-finger scroll and event taps keep working
  // (the pinch only claims two fingers). focalY is page-relative, so subtract
  // the viewport top. While the pinch is active the ScrollView's own scrolling
  // is DISABLED: with two owners (native pan + our per-frame scrollTo) the
  // position jittered — the pinch is the single owner, and it pans too, by
  // tracking the LIVE focal point instead of the gesture-start one.
  const [pinching, setPinching] = useState(false);
  const pinchGesture = useMemo(() => Gesture.Pinch()
    .onStart(e => {
      zoomBase.set(hourH.get());
      const vf = e.focalY - scrollTopSV.get();
      vFocal.set(vf);
      focalContentY.set(scrollY.get() + vf);
      runOnJS(setPinching)(true);
    })
    .onUpdate(e => {
      const raw = zoomBase.get() * e.scale;
      const nh = raw < ZOOM_HOUR_MIN ? ZOOM_HOUR_MIN : raw > ZOOM_HOUR_MAX ? ZOOM_HOUR_MAX : raw;
      hourH.set(nh);
      // anchor rides the fingers: same content point stays under the (moving) focal
      const vf = e.focalY - scrollTopSV.get();
      const newScroll = focalContentY.get() * (nh / zoomBase.get()) - vf;
      const clamped = newScroll < 0 ? 0 : newScroll;
      scrollY.set(clamped); // keep the shared value honest for the next gesture
      scrollTo(scrollRef, 0, clamped, false);
    })
    .onFinalize(() => { runOnJS(setPinching)(false); })
    .simultaneousWithExternalGesture(scrollRef as any), []);

  const nowMin = now.getHours() * 60 + now.getMinutes();

  return (
    <GestureDetector gesture={pinchGesture}>
      <View style={{ flex: 1 }}>
        {/* day header row */}
        <View style={{ flexDirection: "row", paddingLeft: GUTTER, paddingVertical: 6, borderBottomWidth: hasAllDay ? 0 : 1, borderColor: colors.borderSubtle }}>
          {days.map((d, i) => {
            const today = isSameDay(d, now);
            return (
              <View key={i} style={{ width: colW, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 5 }}>
                <Text style={{ fontFamily: fonts.sans, fontSize: 11, color: today ? colors.textPrimary : colors.textSecondary }}>
                  {dayjs(d).format(days.length === 1 ? "dddd" : "dd").toUpperCase()}
                </Text>
                <View style={{
                  minWidth: 21, height: 21, borderRadius: 11, paddingHorizontal: 3,
                  alignItems: "center", justifyContent: "center",
                  overflow: "hidden",
                }}>
                  {today ? (
                    <View pointerEvents="none" style={{
                      position: "absolute", inset: 0, borderRadius: 11,
                      borderWidth: 2, borderColor: colors.nowLine,
                    }} />
                  ) : null}
                  <Text style={{ fontFamily: fonts.sansSemibold, fontSize: 12, color: colors.textPrimary }}>
                    {d.getDate()}
                  </Text>
                </View>
              </View>
            );
          })}
        </View>

        {/* all-day events — continuous bars spanning their days */}
        {hasAllDay && (
          <View style={{
            marginLeft: GUTTER, height: laneCount * ALLDAY_LANE_H + 4,
            borderBottomWidth: 1, borderColor: colors.borderSubtle,
          }}>
            {visibleSpans.map(sp => (
              <Tap
                key={sp.event.id}
                onPress={() => onPressEvent(sp.event)}
                accessibilityLabel={`${isCalendarTask(sp.event) ? "Task deadline" : "All-day event"}, ${sp.event.title || "Untitled event"}${waitingLabel(waits(sp.event))}`}
                style={{
                position: "absolute",
                left: sp.startCol * colW + 1,
                width: (sp.endCol - sp.startCol + 1) * colW - 2,
                top: sp.lane * ALLDAY_LANE_H,
                height: ALLDAY_LANE_H - 4,
                backgroundColor: eventPigmentOf(sp.event).color,
                borderRadius: nativeRadii.weekBar, paddingHorizontal: 5, justifyContent: "center",
              }}>
                <Text numberOfLines={1} style={{ fontFamily: fonts.sans, fontSize: 11, color: eventPigmentOf(sp.event).ink }}><WaitingMark color={eventPigmentOf(sp.event).ink} item={sp.event} size={10} />{isCalendarTask(sp.event) ? <><TaskStatusIcon status={sp.event.calendarTask.status} size={10} color={eventPigmentOf(sp.event).ink} />{" "}<Text style={{ textDecorationLine: sp.event.calendarTask.status === "completed" ? "line-through" : "none" }}>{sp.event.title}</Text></> : sp.event.title}</Text>
              </Tap>
            ))}
            {hiddenSpans > 0 && (
              <Text style={{ position: "absolute", right: 4, bottom: 2, fontFamily: fonts.sans, fontSize: 11, color: colors.textSecondary }}>
                +{hiddenSpans}
              </Text>
            )}
          </View>
        )}

        <ScrollView
          ref={scrollRef as any} // RNGH ScrollView; reanimated scrollTo resolves the native node
          scrollEnabled={!pinching} // during a pinch the gesture owns the scroll position
          onLayout={e => { scrollTopSV.set(e.nativeEvent.layout.y); }}
          onScroll={e => { scrollPosRef.current = e.nativeEvent.contentOffset.y; scrollY.set(e.nativeEvent.contentOffset.y); }}
          scrollEventThrottle={16}
          showsVerticalScrollIndicator={false}
        >
          <Animated.View style={contentStyle}>
            {/* hour lines + labels — each tracks the live hour height */}
            {Array.from({ length: 24 }, (_, h) => (
              <HourLine key={h} h={h} hourH={hourH} />
            ))}
            {/* column separators */}
            {days.length > 1 && days.map((_, i) => i > 0 && (
              <View key={i} style={{ position: "absolute", left: GUTTER + i * colW, top: 0, bottom: 0, width: 1, backgroundColor: colors.borderSubtle }} />
            ))}

            {/* empty-slot gestures — sits under the event blocks */}
            <GestureDetector gesture={gridGesture}>
              <Animated.View style={[{ position: "absolute", left: GUTTER, top: 0, width: width - GUTTER }, gridOverlayStyle]} />
            </GestureDetector>

            {/* events — hold a movable block to pick it up; locked ones wear 🔒.
                Overlap layout differs by mode: DAY has room, so overlapping events
                sit side by side in lanes; WEEK columns are too narrow for lanes —
                there overlaps CASCADE (Google-mobile style): each level shifts
                right and draws on top, leaving the underlying event's stripe. */}
            {blocksReady && segmentsByDay.map((segs, di) => segs.map((s, si) => {
              const isDayMode = days.length === 1;
              const laneW = (colW - 4) / s.cols;
              const step = Math.min(CASCADE_OFFSET, (colW - 20) / CASCADE_MAX_LEVELS);
              const offset = isDayMode ? s.col * laneW : Math.min(s.col, CASCADE_MAX_LEVELS) * step;
              const w = isDayMode ? laneW - 2 : colW - 4 - offset;
              return (
                <TimelineEventBlock
                  key={s.event.id + si}
                  event={s.event}
                  startMin={s.startMin}
                  endMin={s.endMin}
                  left={GUTTER + di * colW + 2 + offset}
                  width={w}
                  zIndex={s.col + 1}
                  hourH={hourH}
                  showTime={s.endMin - s.startMin >= 40 && w > 60}
                  timeFormat={timeFormat}
                  color={eventPigmentOf(s.event).color}
                  ink={eventPigmentOf(s.event).ink}
                  dayIndex={di}
                  daysCount={days.length}
                  colW={colW}
                  movable={canMoveEvent(s.event)}
                  onPress={onPressEvent}
                  onMove={onMoveEvent}
                />
              );
            }))}

            {/* drag/tap draft ghost — grabbable: corner dots resize, middle moves.
                Position comes from shared values (snaps to 15-min steps); the
                times in the label are the snapped draft state. */}
            {draft && (() => {
              const handleDot = {
                position: "absolute" as const, width: 11, height: 11, borderRadius: 6,
                backgroundColor: colors.surfaceCanvas, borderWidth: 2, borderColor: colors.controlFill,
              };
              return (
                <GestureDetector key="draft" gesture={draftGesture}>
                  <Animated.View style={[{
                    position: "absolute",
                    // Keep some resting room at the screen edge; the original
                    // centered lift scale can then grow without being clipped.
                    width: ghostWidth,
                    borderRadius: nativeRadii.weekBlock, borderWidth: 1.5,
                    // neutral scrim, not accent: reads over any event color beneath
                    // (dark mode darkens what's under, light mode lightens it)
                    borderColor: colors.controlFill,
                    backgroundColor: `${colors.surfacePanel}99`,
                    paddingHorizontal: 5, paddingTop: 3,
                  }, ghostStyle, grabStyle]}>
                    <Text style={{ fontFamily: fonts.sansSemibold, fontSize: 11, color: colors.textSecondary }}>
                      {formatTime(draft.start, timeFormat)} – {formatTime(draft.end, timeFormat)}
                    </Text>
                    <View style={[handleDot, { top: -6, left: 12 }]} />
                    <View style={[handleDot, { bottom: -6, right: 12 }]} />
                  </Animated.View>
                </GestureDetector>
              );
            })()}

            {/* now indicator */}
            {days.map((d, di) => isSameDay(d, now) && (
              <NowIndicator key="now" hourH={hourH} nowMin={nowMin} left={GUTTER + di * colW} colW={colW} />
            ))}
          </Animated.View>
        </ScrollView>
      </View>
    </GestureDetector>
  );
}

// One hour gridline + its label, positioned at the live hour height.
function HourLine({ h, hourH }: { h: number; hourH: SharedValue<number> }) {
  const style = useAnimatedStyle(() => ({ top: h * hourH.get() }));
  return (
    <Animated.View style={[{ position: "absolute", left: 0, right: 0 }, style]}>
      <View style={{ position: "absolute", left: GUTTER, right: 0, height: 1, backgroundColor: colors.borderSubtle }} />
      {h > 0 && (
        <Text style={{ position: "absolute", top: -6, width: GUTTER - 8, textAlign: "right", fontFamily: fonts.sans, fontSize: 11, color: colors.textSecondary }}>
          {h}:00
        </Text>
      )}
    </Animated.View>
  );
}

function NowIndicator({ hourH, nowMin, left, colW }: { hourH: SharedValue<number>; nowMin: number; left: number; colW: number }) {
  const style = useAnimatedStyle(() => ({ top: (nowMin / 60) * hourH.get() - 1 }));
  return (
    <Animated.View pointerEvents="none" style={[{ position: "absolute", left, width: colW }, style]}>
      <View style={{ height: 2, backgroundColor: colors.nowLine, borderRadius: 1 }} />
      <View style={{ position: "absolute", left: -3, top: -2.5, width: 7, height: 7, borderRadius: 4, backgroundColor: colors.nowLine }} />
    </Animated.View>
  );
}

type BlockProps = {
  event: Event;
  startMin: number; endMin: number;    // event's minutes-from-midnight (clipped to day)
  left: number; width: number;         // horizontal px — unaffected by vertical zoom
  zIndex: number;                       // cascade stacking — later overlaps draw on top
  hourH: SharedValue<number>;
  showTime: boolean;
  timeFormat: TimeFormat;
  color: string;
  ink: string;                          // text on `color`
  dayIndex: number;
  daysCount: number;
  colW: number;
  movable: boolean;                     // edit rights + not recurring
  onPress: (e: Event) => void;
  onMove: (e: Event, dayDelta: number, minDelta: number) => void;
};

// An event block: tap opens its detail; a HOLD picks the block up and moves it
// (vertical = continuous time, horizontal = whole-day snaps). Blocks that
// can't move — read-only calendars, recurring series — wear a small lock.
//
// Vertical position/height derive from the shared hour height via a reaction,
// so a pinch reflows every block on the UI thread. Flicker-free drop: on commit
// the raw drag is FOLDED into topSV/leftSV while the transforms zero out in the
// same batch — identical pixel before and after — then the layout effect glides
// to the snapped spot.
// memo is load-bearing: every draft snap-step re-renders the page — without it
// each 15-min ghost move re-rendered EVERY block on screen.
const TimelineEventBlock = memo(function TimelineEventBlock({
  event, startMin, endMin, left, width, zIndex, hourH, showTime, timeFormat, color, ink, dayIndex, daysCount, colW, movable, onPress, onMove,
}: BlockProps) {
  const waits = useWaits();
  const live = useRef({ event, dayIndex, daysCount, colW, onMove });
  live.current = { event, dayIndex, daysCount, colW, onMove };

  const baseTop = (h: number) => (startMin / 60) * h;
  const baseH = (h: number) => Math.max(((endMin - startMin) / 60) * h - 2, 18);

  const leftSV = useSharedValue(left);
  // Seed from the default hour height (a constant) — reading hourH.value here
  // would be a render-time shared-value read. The mount effect below immediately
  // corrects to the live value, and the zoom reaction keeps it in sync.
  const topSV = useSharedValue(baseTop(HOUR_H));
  const heightSV = useSharedValue(baseH(HOUR_H));
  const tx = useSharedValue(0);
  const ty = useSharedValue(0);
  const lift = useSharedValue(1);
  const dragging = useSharedValue(false);
  const ndTarget = useSharedValue(0);
  const minPrev = useSharedValue(0);
  const dayIdxSV = useSharedValue(dayIndex);
  const boundsSV = useSharedValue(daysCount - 1);
  const colWSV = useSharedValue(colW);
  useEffect(() => {
    dayIdxSV.set(dayIndex);
    boundsSV.set(daysCount - 1);
    colWSV.set(colW);
  }, [dayIndex, daysCount, colW]);

  // Zoom: reflow to the live hour height on the UI thread (skip while dragging —
  // the gesture owns the position then). Math is inlined; baseTop/baseH are JS
  // closures and can't be called from this worklet.
  useAnimatedReaction(() => hourH.get(), (h) => {
    if (dragging.get()) return;
    topSV.set((startMin / 60) * h);
    heightSV.set(Math.max(((endMin - startMin) / 60) * h - 2, 18));
  }, [startMin, endMin]);

  // layout sync: after a committed move the folded top equals the new base, so
  // this glide is the drop's settle onto the grid (horizontal/day too)
  const mounted = useRef(false);
  useEffect(() => {
    const h = hourH.get();
    if (!mounted.current) {
      mounted.current = true;
      leftSV.set(left); topSV.set(baseTop(h)); heightSV.set(baseH(h));
      return;
    }
    leftSV.set(withTiming(left, { duration: GHOST_SETTLE_MS }));
    topSV.set(withTiming(baseTop(h), { duration: GHOST_SETTLE_MS }));
    heightSV.set(baseH(h)); // duration is unchanged by a move — snap
  }, [left, startMin, endMin]);

  // live time range preview while dragging (snapped, deduped)
  const [preview, setPreview] = useState<null | { day: number; min: number }>(null);
  const showPreview = (day: number, min: number) => setPreview({ day, min });
  const clearPreview = () => setPreview(null);

  const commit = (rawTx: number, rawTy: number) => {
    const { event, dayIndex, daysCount, colW, onMove } = live.current;
    const dayDelta = clamp(Math.round(rawTx / colW), -dayIndex, daysCount - 1 - dayIndex);
    const minDelta = Math.round((rawTy / hourH.get()) * 60 / SNAP_DRAG_MIN) * SNAP_DRAG_MIN;
    setPreview(null);
    if (dayDelta === 0 && minDelta === 0) {
      tx.set(withTiming(0, { duration: GHOST_SETTLE_MS }));
      ty.set(withTiming(0, { duration: GHOST_SETTLE_MS }));
      return;
    }
    // fold drag into the base coords + zero transforms — one batch, same pixel
    leftSV.set(leftSV.get() + tx.get());
    topSV.set(topSV.get() + ty.get());
    tx.set(0);
    ty.set(0);
    onMove(event, dayDelta, minDelta);
  };
  const startHaptic = () => thump();

  const gesture = useMemo(() => Gesture.Pan()
    .enabled(movable)
    .activateAfterLongPress(HOLD_GRAB_MS)
    .onStart(() => {
      dragging.set(true);
      lift.set(withSpring(GRAB_SCALE, GRAB_SPRING));
      ndTarget.set(0);
      minPrev.set(0);
      runOnJS(startHaptic)();
    })
    .onUpdate(e => {
      ty.set(e.translationY);
      const nd = Math.min(Math.max(Math.round(e.translationX / colWSV.get()), -dayIdxSV.get()), boundsSV.get() - dayIdxSV.get());
      const m = Math.round((e.translationY / hourH.get()) * 60 / SNAP_DRAG_MIN) * SNAP_DRAG_MIN;
      if (ndTarget.get() !== nd) {
        ndTarget.set(nd);
        tx.set(withTiming(nd * colWSV.get(), { duration: 80 }));
      }
      if (minPrev.get() !== m || ndTarget.get() !== nd) {
        minPrev.set(m);
        runOnJS(showPreview)(nd, m);
      }
    })
    .onEnd(e => { runOnJS(commit)(e.translationX, e.translationY); })
    .onFinalize(() => {
      dragging.set(false);
      lift.set(withSpring(1, GRAB_SPRING));
      runOnJS(clearPreview)();
    }),
  // eslint-disable-next-line react-hooks/exhaustive-deps
  [movable]);

  const animStyle = useAnimatedStyle(() => ({
    left: leftSV.get(),
    top: topSV.get(),
    height: heightSV.get(),
    transform: [{ translateX: tx.get() }, { translateY: ty.get() }, { scale: lift.get() }],
    zIndex: lift.get() > 1 ? 10 : 0,
    boxShadow: lift.get() > 1 ? LIFTED : [],
  }));

  const shiftMs = preview ? (preview.day * 24 * 60 + preview.min) * 60000 : 0;
  const dur = endMin - startMin;

  const block = (
    <Animated.View style={[{ position: "absolute", width, zIndex }, animStyle]}>
      <Tap
        onPress={() => onPress(event)}
        accessibilityLabel={`${event.title || "Untitled event"}, ${formatTime(new Date(event.start.getTime() + shiftMs), timeFormat)} to ${formatTime(new Date(event.end.getTime() + shiftMs), timeFormat)}${waitingLabel(waits(event))}`}
        style={{
          flex: 1,
          backgroundColor: color,
          // bg-colored hairline separates cascaded cards from the one beneath
          borderWidth: 1, borderColor: colors.surfacePanel,
          borderRadius: nativeRadii.weekBlock, paddingHorizontal: 5, paddingTop: 3,
          overflow: "hidden",
        }}
      >
        <Text numberOfLines={dur >= 30 ? 2 : 1} style={{ fontFamily: fonts.sansSemibold, fontSize: 11, color: ink, paddingRight: movable ? 0 : 10 }}>
          <WaitingMark color={ink} item={event} size={10} />
          {isCalendarTask(event) ? <><TaskStatusIcon status={event.calendarTask.status} size={10} color={ink} />{" "}<Text style={{ textDecorationLine: event.calendarTask.status === "completed" ? "line-through" : "none" }}>{event.title}</Text></> : event.title}
        </Text>
        {(showTime || preview !== null) && (
          <Text style={{ fontFamily: fonts.sans, fontSize: 11, color: ink }}>
            {formatTime(new Date(event.start.getTime() + shiftMs), timeFormat)}{!isCalendarTask(event) ? ` – ${formatTime(new Date(event.end.getTime() + shiftMs), timeFormat)}` : ""}
          </Text>
        )}
        {!movable && !isCalendarTask(event) && (
          <Feather name="lock" size={8} color={ink} style={{ position: "absolute", top: 3, right: 3, }} />
        )}
      </Tap>
    </Animated.View>
  );

  // Locked blocks skip the GestureDetector entirely — handler registration is a
  // real per-mount cost and recurring/read-only events can't be dragged anyway.
  return movable ? <GestureDetector gesture={gesture}>{block}</GestureDetector> : block;
})
