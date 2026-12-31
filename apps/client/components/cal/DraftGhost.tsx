import { nativeRadii, typeSizes } from "@musubi/design-system";
import { useMemo, useRef } from "react";
import { Text, View } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import { runOnJS } from "react-native-reanimated";
import { colors, fonts } from "@/constants/theme";
import { tap, thump } from "@/lib/haptics";
import { clockMinutes, dateAt, dayOf } from "./dates";
import { snapMinutes } from "./drag";
import { heightOf, leftOf, minutesOf, yOf, type HourPlace } from "./HourGrid";
import { clamp, GRAB_DOT_HIT, HOLD_CREATE_MS, HOLD_GRAB_MS, SNAP_DRAG_MIN, type Draft } from "./layout";
import { useCalendarText } from "./text";

type Options = { onDraft: (draft: Draft) => void; place: HourPlace };

/** The empty hours: a tap adds an hour there, holding and dragging draws its length. */
export function useDrawDraft({ onDraft, place }: Options) {
  const live = useRef({ onDraft, place });
  live.current = { onDraft, place };
  const from = useRef({ day: 0, minutes: 0 });
  const last = useRef("");
  const gesture = useMemo(() => {
    /** Both in the surface, which begins at the first open hour. */
    const at = (x: number, y: number) => {
      const { place } = live.current;
      return { day: place.days[clamp(Math.floor(x / place.columnWidth), 0, place.days.length - 1)], minutes: minutesOf(place, y + place.top) };
    };
    const draw = (day: number, start: number, end: number) => {
      const key = `${day} ${start} ${end}`;
      if (key === last.current) return;
      last.current = key;
      live.current.onDraft({ end: dateAt(day, end), start: dateAt(day, start) });
    };
    const press = (x: number, y: number) => {
      const { day, minutes } = at(x, y), start = Math.floor(minutes / 60) * 60;
      tap();
      last.current = "";
      draw(day, start, start + 60);
    };
    const begin = (x: number, y: number) => {
      const { day, minutes } = at(x, y);
      from.current = { day, minutes: snapMinutes(minutes) };
      last.current = "";
      thump();
      draw(day, from.current.minutes, from.current.minutes + 60);
    };
    const pull = (y: number) => {
      const { day, minutes } = from.current, to = snapMinutes(at(0, y).minutes);
      if (to === minutes) return;
      draw(day, Math.min(minutes, to), Math.max(minutes, to));
    };
    return Gesture.Race(
      Gesture.Pan().activateAfterLongPress(HOLD_CREATE_MS)
        .onStart((event) => { runOnJS(begin)(event.x, event.y); })
        .onUpdate((event) => { runOnJS(pull)(event.y); }),
      Gesture.Tap().maxDuration(250).onEnd((event, isDone) => { if (isDone) runOnJS(press)(event.x, event.y); }),
    );
  }, []);
  return {
    surface: () => (
      <GestureDetector gesture={gesture}>
        <View style={{ height: heightOf(place), left: place.gutter, position: "absolute", right: 0, top: place.top }} />
      </GestureDetector>
    ),
  };
}

const DOT = 11;

/** The event that is being written, in its place. Its corners change the length, the rest moves it. */
export function DraftGhost({ draft, onDraft, place }: Options & { draft: Draft }) {
  const text = useCalendarText();
  const live = useRef({ draft, onDraft, place });
  live.current = { draft, onDraft, place };
  const grabbed = useRef<{ part: "start" | "end" | "all"; column: number; start: number; length: number } | null>(null);
  const last = useRef("");

  const day = dayOf(draft.start), column = place.days.indexOf(day);
  const start = clockMinutes(draft.start), length = (draft.end.getTime() - draft.start.getTime()) / 60_000;
  const height = Math.max((length / 60) * place.hour - 2, 18), width = place.columnWidth - place.gap;

  const gesture = useMemo(() => {
    const grab = (x: number, y: number, w: number, h: number) => {
      const { draft, place } = live.current;
      // Finger-sized corners, but the middle of a small block still moves it.
      const hitX = Math.min(GRAB_DOT_HIT, w / 2), hitY = Math.min(GRAB_DOT_HIT, Math.max(h / 3, 14));
      grabbed.current = {
        column: place.days.indexOf(dayOf(draft.start)), length: (draft.end.getTime() - draft.start.getTime()) / 60_000,
        part: x <= hitX && y <= hitY ? "start" : x >= w - hitX && y >= h - hitY ? "end" : "all", start: clockMinutes(draft.start),
      };
      last.current = "";
      thump();
    };
    const move = (tx: number, ty: number) => {
      const from = grabbed.current;
      if (!from) return;
      const { onDraft, place } = live.current;
      const by = Math.round(((ty / place.hour) * 60) / SNAP_DRAG_MIN) * SNAP_DRAG_MIN, end = from.start + from.length;
      const next = from.part === "start" ? { column: from.column, end, start: clamp(from.start + by, 0, end - SNAP_DRAG_MIN) }
        : from.part === "end" ? { column: from.column, end: clamp(end + by, from.start + SNAP_DRAG_MIN, 24 * 60), start: from.start }
        : (() => {
          const start = clamp(from.start + by, 0, Math.max(0, 24 * 60 - from.length));
          return { column: clamp(from.column + Math.round(tx / place.columnWidth), 0, place.days.length - 1), end: start + from.length, start };
        })();
      const key = `${next.column} ${next.start} ${next.end}`;
      if (key === last.current) return;
      last.current = key;
      const day = place.days[next.column];
      onDraft({ end: dateAt(day, next.end), start: dateAt(day, next.start) });
    };
    return { grab, move };
  }, []);
  const pan = useMemo(() => Gesture.Pan().hitSlop({ bottom: 12, top: 12 }).activateAfterLongPress(HOLD_GRAB_MS)
    .onStart((event) => { runOnJS(gesture.grab)(event.x, event.y, width, height); })
    .onUpdate((event) => { runOnJS(gesture.move)(event.translationX, event.translationY); }),
  // The size at the moment of the grab is enough; a new gesture would end the drag.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  [gesture]);

  if (column < 0) return null;
  const dot = { backgroundColor: colors.surfacePanel, borderColor: colors.controlFill, borderRadius: DOT, borderWidth: 2, height: DOT, position: "absolute" as const, width: DOT };
  return (
    <GestureDetector gesture={pan}>
      <View
        accessibilityLabel={text.t("range", { end: text.time(draft.end), start: text.time(draft.start) })} accessible
        style={{
          backgroundColor: `${colors.surfacePanel}99`, borderColor: colors.controlFill, borderRadius: nativeRadii.weekBlock, borderWidth: 1.5,
          height, left: leftOf(place, column), paddingHorizontal: 3, paddingTop: 2, position: "absolute", top: yOf(place, start), width,
        }}
      >
        <Text numberOfLines={height > 30 ? 2 : 1} style={{ color: colors.textPrimary, fontFamily: fonts.sansSemibold, fontSize: typeSizes[11], fontVariant: ["tabular-nums"], includeFontPadding: false, lineHeight: 12 }}>
          {text.time(draft.start)}–{text.time(draft.end)}
        </Text>
        <View style={[dot, { left: 6, top: -DOT / 2 }]} />
        <View style={[dot, { bottom: -DOT / 2, right: 6 }]} />
      </View>
    </GestureDetector>
  );
}
