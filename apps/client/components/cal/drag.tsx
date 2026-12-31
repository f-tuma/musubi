import type { DayNumber } from "@musubi/calendar/view";
import { motionDurations, nativeRadii, typeSizes } from "@musubi/design-system";
import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Text, View, type StyleProp, type ViewStyle } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, { runOnJS, useAnimatedStyle, useReducedMotion, useSharedValue, withTiming, type SharedValue } from "react-native-reanimated";
import { colors, fonts, nativeShadow } from "@/constants/theme";
import { thump, tap } from "@/lib/haptics";
import { dateAt } from "./dates";
import { EventBlock, type BlockLayout } from "./EventBlock";
import type { TimedItem } from "./items";
import { GRAB_SCALE, HOLD_GRAB_MS, SNAP_DRAG_MIN, type Rect } from "./layout";
import { useCalendarText } from "./text";
import type { Drawn, Viewer } from "./viewer";

const LIFTED = nativeShadow("lifted");
const HINT = nativeShadow("hint");
/** How far a finger goes before a place at the edge counts: the block may have lain there. */
const LEAVES = 24, HOUR = 3_600_000;
const EDGE = 56, SCROLL_STEP = 7;
/** The place at the bottom that leaves everything as it was. */
export const KEEP_HEIGHT = 52;

/** What was picked up. */
export type Held = { drawn: Drawn; layout: BlockLayout; start: Date; end: Date };
/** Where it would land; `minutes` null is the whole day, and null altogether leaves it as it was. */
export type DropTarget = { day: DayNumber; minutes: number | null } | null;
/** A finger and the top left corner of the block, both from the corner of the page. */
export type DragPoint = { blockX: number; blockY: number; fingerX: number; fingerY: number; hasLeft: boolean };

type Options = {
  onDrop: (held: Held, target: NonNullable<DropTarget>) => void;
  /** Between these the page scrolls when the finger is at the edge. */
  edges: () => { top: number; bottom: number };
  scrollBy: (distance: number) => void;
  target: (point: DragPoint, held: Held) => DropTarget;
};

export type Drag = ReturnType<typeof useDrag>;

/** Holding a block picks it up and moves it with the finger; its time goes by quarters of an hour. */
export function useDrag(options: Options) {
  const live = useRef(options);
  live.current = options;
  const x = useSharedValue(0), y = useSharedValue(0);
  const [held, setHeld] = useState<{ box: Rect; held: Held } | null>(null);
  const [target, setTarget] = useState<DropTarget>(null);
  const state = useRef<{ box: Rect; held: Held; inX: number; inY: number; tx: number; ty: number; frame: number; target: DropTarget; hasLeft: boolean } | null>(null);

  const hand = useMemo(() => {
    const look = () => {
      const now = state.current;
      if (!now) return;
      const { box, inX, inY, tx, ty } = now;
      now.hasLeft ||= Math.hypot(tx, ty) > LEAVES;
      const next = live.current.target({ blockX: box.x + tx, blockY: box.y + ty, fingerX: box.x + inX + tx, fingerY: box.y + inY + ty, hasLeft: now.hasLeft }, now.held);
      if (next?.day === now.target?.day && next?.minutes === now.target?.minutes) return;
      now.target = next;
      setTarget(next);
    };
    const roll = () => {
      const now = state.current;
      if (!now) return;
      now.frame = requestAnimationFrame(roll);
      if (!now.hasLeft) return;
      const finger = now.box.y + now.inY + now.ty, { bottom, top } = live.current.edges();
      const way = finger > top && finger < top + EDGE ? -1 : finger < bottom && finger > bottom - EDGE ? 1 : 0;
      if (!way) return;
      live.current.scrollBy(way * SCROLL_STEP);
      look();
    };
    const finish = (isDropped: boolean) => {
      const last = state.current;
      if (!last) return;
      cancelAnimationFrame(last.frame);
      state.current = null;
      setHeld(null);
      setTarget(null);
      if (isDropped && last.target && last.hasLeft) { tap(); live.current.onDrop(last.held, last.target); }
    };
    return {
      finish, look,
      move(tx: number, ty: number) {
        if (!state.current) return;
        Object.assign(state.current, { tx, ty });
        look();
      },
      start(what: Held, box: Rect, inX: number, inY: number) {
        thump();
        state.current = { box, frame: 0, hasLeft: false, held: what, inX, inY, target: null, tx: 0, ty: 0 };
        setHeld({ box, held: what });
        look();
        state.current.frame = requestAnimationFrame(roll);
      },
    };
  }, []);
  // A page that goes away takes the drag with it.
  useEffect(() => () => hand.finish(false), [hand]);
  return { hand, held, target, x, y };
}

/** Around a block that can be moved. `box` tells where it lies in the page when it is picked up. */
export const HoldToMove = memo(function HoldToMove({ box, children, drag, held, style }: {
  box: () => Rect; children: ReactNode; drag: Pick<Drag, "hand" | "x" | "y">; held: Held; style: StyleProp<ViewStyle>;
}) {
  const { hand, x, y } = drag;
  const live = useRef({ box, held });
  live.current = { box, held };
  const gesture = useMemo(() => {
    const start = (inX: number, inY: number) => hand.start(live.current.held, live.current.box(), inX, inY);
    return Gesture.Pan().activateAfterLongPress(HOLD_GRAB_MS)
      .onStart((event) => { x.set(0); y.set(0); runOnJS(start)(event.x, event.y); })
      .onUpdate((event) => {
        x.set(event.translationX);
        y.set(event.translationY);
        runOnJS(hand.move)(event.translationX, event.translationY);
      })
      .onFinalize((_, isDone) => { runOnJS(hand.finish)(isDone); });
  }, [hand, x, y]);
  return <GestureDetector gesture={gesture}><View collapsable={false} style={style}>{children}</View></GestureDetector>;
});

/** The block under the finger with its new time, and the place that leaves it as it was. */
export function DragGhost({ bottomInset, day, drag, items, now, viewer, width }: {
  /** What else has a time there. */
  items: readonly TimedItem[];
  bottomInset: number; day: DayNumber; drag: { held: { box: Rect; held: Held }; target: DropTarget; x: SharedValue<number>; y: SharedValue<number> }; now: number; viewer: Viewer; width: number;
}) {
  const { held: { box, held }, target, x, y } = drag;
  const text = useCalendarText();
  const isStill = useReducedMotion();
  const lift = useSharedValue(1);
  useEffect(() => { if (!isStill) lift.set(withTiming(GRAB_SCALE, { duration: motionDurations.native.fast })); }, [isStill, lift]);
  const place = useAnimatedStyle(() => ({ transform: [{ translateX: x.get() }, { translateY: y.get() }, { scale: lift.get() }] }));
  const follow = useAnimatedStyle(() => ({ transform: [{ translateY: y.get() }] }));
  const length = held.end.getTime() - held.start.getTime();
  const time = !target ? text.t("move.keep")
    : target.minutes === null ? `${text.day(target.day, { weekday: "short" })} ${text.t("allDay")}`
    : text.moveTime(target.day, target.minutes, held.drawn.event.isAllDay ? HOUR : length);
  // A taken time stops nothing; it is only said.
  const from = target?.minutes != null ? dateAt(target.day, target.minutes).getTime() : null;
  const other = from === null ? undefined : items.find(({ drawn, end, id, start }) =>
    id !== held.drawn.event.id && drawn.block?.kind === "event" && start < from + (held.drawn.event.isAllDay ? HOUR : length) && end > from);
  return (
    <View pointerEvents="none" style={{ bottom: 0, left: 0, position: "absolute", right: 0, top: 0, zIndex: 20 }}>
      <Animated.View style={[{ borderRadius: nativeRadii.block, boxShadow: LIFTED, height: box.h, left: box.x, position: "absolute", top: box.y, width: box.w }, place]}>
        <EventBlock day={day} drawn={held.drawn} height={box.h} layout={held.layout} now={now} style={{ flex: 1 }} viewer={viewer} width={box.w} />
      </Animated.View>
      <Animated.View style={[{ alignItems: "center", left: 0, position: "absolute", top: box.y - 44, width }, follow]}>
        <View style={{ backgroundColor: colors.controlFill, borderRadius: nativeRadii.pill, boxShadow: HINT, marginHorizontal: 16, paddingHorizontal: 14, paddingVertical: 7 }}>
          <Text accessibilityLiveRegion="polite" numberOfLines={1} style={{ color: colors.controlOnFill, fontFamily: fonts.sansSemibold, fontSize: typeSizes[13], fontVariant: ["tabular-nums"] }}>{other ? text.t("move.together", { name: text.name(other.drawn), time }) : time}</Text>
        </View>
      </Animated.View>
      <View style={{ bottom: bottomInset, left: 16, position: "absolute", right: 16 }}>
        <View style={{
          alignItems: "center", backgroundColor: target ? colors.surfaceQuiet : colors.controlFill, borderRadius: nativeRadii.pill, boxShadow: HINT, justifyContent: "center", minHeight: KEEP_HEIGHT,
        }}>
          <Text style={{ color: target ? colors.textPrimary : colors.controlOnFill, fontFamily: fonts.sansSemibold, fontSize: typeSizes[15] }}>{text.t("move.keep")}</Text>
        </View>
      </View>
    </View>
  );
}

/** Minutes after midnight, by quarters of an hour, inside the day. */
export const snapMinutes = (minutes: number) =>
  Math.min(Math.max(Math.round(minutes / SNAP_DRAG_MIN) * SNAP_DRAG_MIN, 0), 24 * 60 - SNAP_DRAG_MIN);
