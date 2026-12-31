import { blockMarks, type DayNumber } from "@musubi/calendar/view";
import { nativeRadii, typeSizes } from "@musubi/design-system";
import { Feather } from "@expo/vector-icons";
import type { Event } from "@musubi/types";
import { memo, type ReactNode } from "react";
import { Pressable, Text, View, type StyleProp, type ViewStyle } from "react-native";
import { colors, fonts } from "@/constants/theme";
import { BLOCK_SHAPE, CalendarShapeMark } from "./CalendarShapeMark";
import { TaskCheck } from "./TaskCheck";
import { useCalendarText } from "./text";
import type { Drawn, Viewer } from "./viewer";

/**
 * The one block of the calendar. Every view, the drag and the widgets' preview
 * draw an event with it, so a state looks the same everywhere.
 *
 * `run`: a day's event with its time under the name. `line`: the same in one row.
 * `column`: beside others at the same time. `week`: the name only, in words.
 * `bar`: one or two rows across whole days. `month`: one row in a cell.
 */
export type BlockLayout = "run" | "line" | "column" | "week" | "bar" | "month";

type Props = {
  drawn: Drawn;
  layout: BlockLayout;
  viewer: Viewer;
  now: number;
  /** The day it is drawn in, for an end on another day. */
  day: DayNumber;
  width: number;
  height: number;
  onPress?: (event: Event) => void;
  onCheck?: (event: Event) => void;
  style?: StyleProp<ViewStyle>;
  /** Text at the end of a bar, such as the day it lasts until. */
  note?: string;
  /** How much of a bar's days are over, 0 to 1. */
  over?: number;
  /** A bar that goes on past an edge has it straight. */
  straight?: { left: boolean; right: boolean };
  /** Beside others in a week there is room for the shape only. */
  shapeOnly?: boolean;
  /** Picked up: its place stays, faded. */
  faded?: boolean;
  selected?: boolean;
};

type Paint = { fill: string; past: string; top?: string; bottom?: string; ink: string; pastInk: string; dashed: boolean };

const flat = (fill: string, ink: string, dashed = false): Paint => ({ dashed, fill, ink, past: fill, pastInk: ink });

function paintOf({ block, task }: Drawn, viewer: Viewer, layout: BlockLayout, selected: boolean): Paint {
  if (task) {
    const done = task.status === "completed";
    const row = layout === "run" || layout === "line" || layout === "bar";
    return flat(row ? (done ? colors.surfaceRowDone : colors.surfaceRow) : colors.surfacePanel, done ? colors.textSecondary : colors.textPrimary);
  }
  if (block.kind === "busy") return flat(colors.busyPrivateFill, colors.busyPrivateText);
  if (block.kind === "outside-profile") return flat(colors.busyOutsideFill, colors.busyOutsideText);
  const tones = viewer.sign(block.calendarID)?.tones;
  if (!tones) return flat(colors.surfaceUnloaded, colors.textPrimary);
  if (selected) return flat(colors.controlFill, colors.controlOnFill);
  if (block.look === "invitation") return flat(colors.surfacePanel, colors.textPrimary, true);
  if (block.look === "cancelled") return flat(tones.past, tones.pastInk);
  const { past, pastInk, ink } = tones;
  const shade = block.gradient ? { bottom: tones.bottom, top: tones.top } : {};
  return { dashed: block.look === "maybe", fill: tones.flat, ink, past, pastInk, ...shade };
}

const gradient = (stops: string): ViewStyle => ({ experimental_backgroundImage: `linear-gradient(180deg, ${stops})` });

const RADIUS: Record<BlockLayout, number> = {
  bar: nativeRadii.weekBar, column: nativeRadii.free, line: nativeRadii.block,
  month: nativeRadii.weekBar, run: nativeRadii.block, week: nativeRadii.weekBlock,
};

export const EventBlock = memo(function EventBlock(props: Props) {
  const { drawn, layout, viewer, onPress, style, straight, faded, over = 0, selected = false, day, height } = props;
  const text = useCalendarText();
  const paint = paintOf(drawn, viewer, layout, selected);
  const { event, block, task } = drawn;
  const phase = block?.phase;
  const running = phase?.is === "running" && block?.kind === "event" && !selected && paint.past !== paint.fill ? phase.elapsed : 0;
  // A bar passes day by day from the left, a timed event from the top.
  const share = layout === "bar" || layout === "month" ? over : running;
  const isPast = share >= 1 || (phase?.is === "past" && !selected);
  const split = !isPast && share > 0 ? share : 0;
  const vertical = running > 0;
  const radius = layout === "bar" && height >= 40 ? nativeRadii.free : task && layout !== "week" && layout !== "month" ? nativeRadii.row : RADIUS[layout];
  const left = straight?.left ? 0 : radius, right = straight?.right ? 0 : radius;

  const content = (ink: string) => <Content {...props} ink={ink} />;
  const cut = `${split * 100}%` as const, whole = `${100 / split}%` as const;

  return (
    <Pressable
      accessibilityLabel={text.label(drawn, viewer, day)}
      accessibilityRole={onPress ? "button" : undefined}
      accessibilityState={selected ? { selected } : undefined}
      disabled={!onPress}
      // A scroll that starts on a block does not press it.
      unstable_pressDelay={90}
      onPress={() => onPress?.(event)}
      style={[{
        backgroundColor: isPast ? paint.past : paint.fill,
        borderBottomLeftRadius: left, borderBottomRightRadius: right,
        borderTopLeftRadius: left, borderTopRightRadius: right,
        borderCurve: "continuous",
        opacity: faded ? 0.35 : 1,
        overflow: "hidden",
      },
      !isPast && paint.top ? gradient(`${paint.top} ${cut}, ${paint.bottom} 100%`) : null,
      style]}
    >
      {({ pressed }) => (
        <>
          {content(isPast ? paint.pastInk : paint.ink)}
          {split > 0 && (
            // What is over is a colour of its own, and its text too. The same
            // content lies in both parts, so the line can cross a word.
            <View
              accessibilityElementsHidden
              importantForAccessibility="no-hide-descendants"
              pointerEvents="none"
              style={[{ backgroundColor: paint.past, left: 0, overflow: "hidden", position: "absolute", top: 0 },
                vertical ? { height: cut, right: 0 } : { bottom: 0, width: cut }]}
            >
              <View style={[{ left: 0, position: "absolute", top: 0 }, vertical ? { height: whole, right: 0 } : { bottom: 0, width: whole }]}>
                {content(paint.pastInk)}
              </View>
            </View>
          )}
          {paint.dashed && (
            <View pointerEvents="none" style={{
              borderColor: isPast ? paint.pastInk : paint.ink, borderRadius: radius, borderStyle: "dashed", borderWidth: 1.5,
              bottom: 0, left: 0, position: "absolute", right: 0, top: 0,
            }} />
          )}
          {pressed && <View pointerEvents="none" style={{ backgroundColor: colors.textPrimary, bottom: 0, left: 0, opacity: 0.08, position: "absolute", right: 0, top: 0 }} />}
        </>
      )}
    </Pressable>
  );
});

type ContentProps = Props & { ink: string };

function Content(props: ContentProps) {
  const { layout, height } = props;
  switch (layout) {
    case "run": return <Run {...props} />;
    case "line": return <Line {...props} />;
    case "column": return <Column {...props} />;
    case "week": return <Week {...props} />;
    case "bar": return height >= 40 ? <Line {...props} /> : <Bar {...props} />;
    case "month": return <Bar {...props} />;
  }
}

/** The name with the one sign before it. */
function Name({ drawn, ink, size, line, lines = 1, short = false, signed = true }: {
  drawn: Drawn; ink: string; size: number; line: number; lines?: number; short?: boolean; signed?: boolean;
}) {
  const text = useCalendarText();
  const { block, task } = drawn;
  const sign = signed && block?.kind === "event" ? block.sign : null;
  const struck = task?.status === "completed" || (block?.kind === "event" && block.look === "cancelled");
  return (
    <Text
      android_hyphenationFrequency="full"
      ellipsizeMode={lines > 1 ? "tail" : "clip"}
      numberOfLines={lines}
      style={{
        color: ink, flexShrink: 1, fontFamily: fonts.sansSemibold, fontSize: size, includeFontPadding: false,
        lineHeight: line, textDecorationLine: struck ? "line-through" : "none",
      }}
      textBreakStrategy="highQuality"
    >
      {sign && <><Feather color={ink} name={SIGNS[sign]} size={size - 1} />{" "}</>}
      {short && block?.kind === "outside-profile" ? text.t("busy.outsideShort") : text.name(drawn)}
    </Text>
  );
}

const SIGNS = { attention: "alert-circle", waiting: "upload-cloud" } as const;

const numbers = { fontVariant: ["tabular-nums" as const], includeFontPadding: false };

function Small({ children, ink, size = typeSizes[15], shrink = false }: { children: ReactNode; ink: string; size?: number; shrink?: boolean }) {
  return (
    <Text numberOfLines={1} style={[{ color: ink, flexShrink: shrink ? 1 : 0, fontFamily: fonts.sans, fontSize: size, lineHeight: Math.ceil(size * 1.35) }, numbers]}>
      {children}
    </Text>
  );
}

/** The shapes of the calendars that show the event. */
export function Marks({ drawn, ink, viewer, width, singleLine }: { drawn: Drawn; ink: string; viewer: Viewer; width: number | "phone-week"; singleLine?: boolean }) {
  const text = useCalendarText();
  const { block, event, task } = drawn;
  if (task) {
    // The list says itself in its own colour: the row has none.
    const sign = viewer.sign(event.calendars[0] ?? "");
    return sign && width !== "phone-week" ? <CalendarShapeMark color={sign.tones.flat} shape={sign.shape} /> : null;
  }
  if (block.kind !== "event") return null;
  const marks = blockMarks(block, width === "phone-week" ? width : { singleLine, width });
  const first = marks.first === null ? undefined : viewer.sign(marks.first);
  return (
    <View style={{ alignItems: "center", flexDirection: "row", gap: 3 }}>
      {first && <CalendarShapeMark color={ink} opacity={0.8} shape={first.shape} />}
      {(marks.others.length > 0 || marks.more > 0) && (
        <View style={{ alignItems: "center", backgroundColor: colors.calendarPad, borderRadius: nativeRadii.pill, flexDirection: "row", gap: 3, minHeight: BLOCK_SHAPE + 6, paddingHorizontal: 3 }}>
          {marks.others.map((id) => {
            const sign = viewer.sign(id);
            return sign && <CalendarShapeMark color={sign.tones.flat} key={id} shape={sign.shape} />;
          })}
          {marks.more > 0 && <Small ink={PAD_INK} size={typeSizes[11]}>{text.t("plus", { count: marks.more })}</Small>}
        </View>
      )}
    </View>
  );
}

/** The pad is light in both schemes. */
const PAD_INK = "#14213d";

function Run(props: ContentProps) {
  const { drawn, ink, viewer, width, day, now, height } = props;
  const text = useCalendarText();
  if (drawn.task || height < 60) return <Line {...props} />;
  const outside = drawn.block.kind === "outside-profile";
  return (
    <View style={{ flex: 1, flexDirection: "row", gap: 8, paddingHorizontal: 18, paddingVertical: 11 }}>
      <View style={{ flex: 1 }}>
        {outside
          ? <Text numberOfLines={1} style={{ color: ink, fontFamily: fonts.sansSemibold, fontSize: typeSizes[16], includeFontPadding: false, lineHeight: 23 }}>{text.t("busy.outsideUntil", { end: text.end(drawn.event.end, day) })}</Text>
          : <Name drawn={drawn} ink={ink} line={23} lines={height > 110 ? 2 : 1} size={typeSizes[18]} />}
        <Small ink={ink} shrink>{outside ? text.t("busy.outsideNote") : text.detail(drawn, day, now)}</Small>
      </View>
      <View style={{ height: 23, justifyContent: "center" }}><Marks drawn={drawn} ink={ink} viewer={viewer} width={width} /></View>
    </View>
  );
}

function Line({ drawn, ink, viewer, width, day, note, onCheck }: ContentProps) {
  const text = useCalendarText();
  const { block, event, task } = drawn;
  const outside = block?.kind === "outside-profile";
  const end = note ?? (outside ? text.t("busy.outsideNote") : event.isAllDay || task ? undefined : text.t("until", { end: text.end(event.end, day) }));
  return (
    <View style={{ alignItems: "center", flexDirection: "row", flex: 1, gap: 10, paddingLeft: task ? 0 : 18, paddingRight: 18 }}>
      {task && <TaskCheck onCheck={onCheck} task={drawn.event} />}
      <View style={{ flex: 1 }}>
        {outside
          ? <Text numberOfLines={1} style={{ color: ink, fontFamily: fonts.sansSemibold, fontSize: typeSizes[15], includeFontPadding: false }}>{text.t("busy.outsideUntil", { end: text.end(event.end, day) })}</Text>
          : <Name drawn={drawn} ink={ink} line={21} size={task ? typeSizes[16] : typeSizes[15]} />}
      </View>
      {end !== undefined && <Small ink={ink}>{end}</Small>}
      <Marks drawn={drawn} ink={ink} singleLine viewer={viewer} width={width} />
    </View>
  );
}

function Column({ drawn, ink, viewer, width, height, day }: ContentProps) {
  const text = useCalendarText();
  const low = height < 56;
  return (
    <View style={{ flex: 1, gap: 2, justifyContent: "space-between", paddingBottom: 7, paddingHorizontal: 10, paddingTop: low ? 5 : 9 }}>
      <Name drawn={drawn} ink={ink} line={19} lines={Math.max(1, Math.floor((height - 36) / 19))} size={typeSizes[15]} />
      <View style={{ alignItems: "center", flexDirection: "row", gap: 4, justifyContent: "space-between" }}>
        <Small ink={ink} shrink size={typeSizes[13]}>{text.t("until", { end: text.end(drawn.event.end, day) })}</Small>
        <Marks drawn={drawn} ink={ink} viewer={viewer} width={width} />
      </View>
    </View>
  );
}

function Week({ drawn, ink, viewer, width, height, shapeOnly }: ContentProps) {
  const text = useCalendarText();
  const { block, event, task } = drawn;
  const wide = width > 90;
  const size = wide ? typeSizes[13] : typeSizes[11], line = wide ? 16 : 12;
  // The shape has the last line to itself, unless there is only one.
  const lines = Math.max(1, Math.floor((height - 5) / line));
  const marks = <Marks drawn={drawn} ink={ink} viewer={viewer} width={wide ? width : "phone-week"} />;
  if (shapeOnly) return <View style={{ alignItems: "center", flex: 1, paddingTop: 5 }}>{marks}</View>;
  const attention = block?.kind === "event" && block.sign;
  return (
    <View style={{ flex: 1, paddingHorizontal: wide ? 6 : 3, paddingTop: lines === 1 ? Math.max(0, (Math.min(height, 24) - line) / 2) : 3 }}>
      <View style={{ alignItems: "center", flexDirection: "row", gap: 3 }}>
        {task && <Feather color={task.status === "completed" ? colors.textSecondary : colors.borderStrong} name={task.status === "completed" ? "check-circle" : "circle"} size={size} />}
        <Name drawn={drawn} ink={ink} line={line} lines={task ? 1 : wide ? Math.max(1, Math.min(2, lines - 1)) : lines > 2 ? lines - 1 : lines} short signed={wide} size={size} />
      </View>
      {wide && !task && lines > 1 && <Small ink={ink} shrink size={typeSizes[12]}>{`${text.time(event.start)}–${text.time(event.end)}`}</Small>}
      {!task && lines > 1 && <View style={{ bottom: 4, position: "absolute", right: 4 }}>{marks}</View>}
      {!wide && attention && lines > 1 && <Feather color={ink} name={SIGNS[attention]} size={BLOCK_SHAPE} style={{ bottom: 4, left: 4, position: "absolute" }} />}
    </View>
  );
}

function Bar({ drawn, ink, viewer, width, height, layout, note }: ContentProps) {
  const { task } = drawn;
  const month = layout === "month";
  const lines = height >= 28 ? 2 : 1;
  const marks = <Marks drawn={drawn} ink={ink} singleLine viewer={viewer} width={month ? width : Math.max(width, 48)} />;
  return (
    <View style={{ alignItems: lines > 1 ? "flex-start" : "center", flex: 1, flexDirection: "row", gap: 3, paddingHorizontal: 4, paddingTop: lines > 1 ? 3 : 0 }}>
      {task && <Feather color={ink} name={task.status === "completed" ? "check-circle" : "circle"} size={typeSizes[11]} />}
      <View style={{ flex: 1 }}><Name drawn={drawn} ink={ink} line={12} lines={lines} short size={typeSizes[11]} /></View>
      {note !== undefined && <Small ink={ink} size={typeSizes[11]}>{note}</Small>}
      {(!month || width >= 72) && <View style={lines > 1 ? { bottom: 4, position: "absolute", right: 4 } : null}>{marks}</View>}
    </View>
  );
}
