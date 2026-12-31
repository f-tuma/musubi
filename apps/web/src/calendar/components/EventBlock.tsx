import type { TaskCircle } from "@musubi/calendar/tasks";
import { blockMarks, ONE_SHAPE_BELOW, type EventBlock as Block } from "@musubi/calendar/view";
import { CloudUpload } from "lucide-react";
import type { CSSProperties, ReactNode } from "react";
import { cn } from "~/lib/utils";
import { pigmentInTime, type CalendarLooks } from "../calendar-looks";
import type { BlockText, BlockWhen } from "../use-block-text";
import { CalendarShape } from "./CalendarShape";
import { TaskCheck } from "./TaskCheck";

/** One line of a block's title, and of its time. */
const LINE = 17;
/** A block this wide keeps its time and place on one line, its shapes beside the title. */
const WIDE = 220;
/** A corner of shapes below the text. */
const CORNER = 15;

type Content = {
  block: Block;
  looks: CalendarLooks;
  selected?: boolean;
  /** A task is a plain row: its circle says the state, its list is the shape at the end. */
  task?: TaskCircle;
  text: BlockText;
  title: string;
};

/**
 * An event in the hours of a day. It fills the element it is in, which is the
 * button and carries `text.label`, so everything here is hidden from readers.
 */
export function EventBlock({ block, covered = false, looks, now, place, room, selected = false, task, text, title, when }: Content & {
  /** A later block lies over the lower right corner. */
  covered?: boolean;
  now: number;
  place?: string | null;
  /** The drawn size in px. Measured once for the whole grid, not per block. */
  room: { width: number; height: number };
  when: BlockWhen;
}) {
  const narrow = room.width < ONE_SHAPE_BELOW;
  const wide = room.width >= WIDE;
  const running = block.phase?.is === "running" && !selected && !task ? block.phase.elapsed : null;
  const split = running === null ? 0 : Math.round(running * room.height);
  // What is over keeps the title and what is left says how much, when each has
  // a line of its own. Otherwise the text goes over the line, once in each ink.
  const parted = running !== null && !narrow && split >= LINE + 2 && room.height - split >= LINE;

  const drawText = (height: number) => (
    <BlockContent
      covered={covered}
      height={height}
      looks={looks}
      block={block}
      narrow={narrow}
      place={place}
      remaining={parted ? null : running === null ? null : text.remaining(when.end, now)}
      selected={selected}
      showTime={!parted}
      task={task}
      text={text}
      title={title}
      when={when}
      wide={wide}
      width={room.width}
    />
  );

  return (
    <BlockSurface block={block} looks={looks} selected={selected} task={task}>
      {running === null ? drawText(room.height) : (
        <>
          <span
            className="clip-part absolute inset-0 bg-pigment-past text-pigment-past-ink"
            style={{ "--clip-part": `inset(0 0 ${room.height - split}px 0)` } as CSSProperties}
          >
            {drawText(parted ? split : room.height)}
          </span>
          <span
            className="clip-part absolute inset-0"
            style={{ "--clip-part": `inset(${split}px 0 0 0)` } as CSSProperties}
          >
            {parted ? (
              <span
                className="absolute inset-x-0 top-(--split) bottom-0 flex items-center gap-1 px-2.5 text-12 leading-none"
                style={{ "--split": `${split}px` } as CSSProperties}
              >
                <span className="min-w-0 flex-1 truncate">{text.remaining(when.end, now)}</span>
                <Marks block={block} looks={looks} singleLine width={room.width} />
              </span>
            ) : drawText(room.height)}
          </span>
        </>
      )}
    </BlockSurface>
  );
}

function BlockContent({ block, covered, height, looks, narrow, place, remaining, selected, showTime, task, text, title, when, wide, width }: Content & {
  covered: boolean;
  height: number;
  narrow: boolean;
  place?: string | null;
  remaining: string | null;
  /** Off in the finished part of a running event, whose rest says the time. */
  showTime: boolean;
  when: BlockWhen;
  wide: boolean;
  width: number;
}) {
  const lines = Math.max(1, Math.floor((height - 1) / LINE));
  const pad = Math.max(0, Math.min(8, Math.floor((height - Math.min(lines, 2) * LINE) / 2)));
  const name = blockTitle(block, title, text);
  const start = text.clock(when.start);
  const marks = showTime ? (
    <Marks block={block} looks={looks} selected={selected} singleLine={lines === 1} task={task} width={width} />
  ) : null;
  const titleStyle = cn(
    "font-bold",
    (block.kind === "event" && block.look === "cancelled") || task === "done" ? "line-through" : null,
  );
  const signs = <Signs block={block} task={task} />;

  if (lines === 1 || task) {
    const time = remaining ?? text.range(when);
    return (
      <span className={cn("absolute inset-0 flex items-center gap-1.5 text-13 leading-tight", narrow ? "px-1.5" : "px-2.5")}>
        <span className={cn("min-w-0 flex-1 truncate", titleStyle)}>{signs}{name}</span>
        {wide && showTime ? <span className="flex-none text-12 tabular-nums">{time}</span> : null}
        {marks}
      </span>
    );
  }

  if (narrow) {
    // The text runs around the shape in the corner, so a short name keeps the
    // whole width and a long one breaks instead of losing its end.
    const textLines = lines > 2 && covered ? lines - 1 : lines;
    return (
      <span
        className="absolute inset-x-2 top-(--pad) h-(--text-height) overflow-hidden text-13 leading-snug hyphens-auto wrap-break-word"
        style={{ "--pad": `${pad}px`, "--text-height": `${textLines * LINE - (textLines * LINE > height - pad ? pad : 0)}px`, "--corner": `${Math.max(0, height - pad * 2 - CORNER)}px` } as CSSProperties}
      >
        {marks ? <span className="float-right h-(--corner) w-0" /> : null}
        {marks ? <span className={cn("clear-both flex h-4 items-end", covered ? "float-left pr-1" : "float-right pl-1")}>{marks}</span> : null}
        <span className={titleStyle}>{signs}{name}</span>
        {showTime ? <span className="block text-12 tabular-nums">{remaining ?? start}</span> : null}
      </span>
    );
  }

  // Two lines are the title and the time. More room lets a long title wrap.
  const corner = !wide && !(covered && lines < 4);
  const titleLines = wide ? 1 : Math.min(3, Math.max(1, showTime ? lines - 1 : lines));
  const time = remaining ?? (covered ? start : text.range(when));
  return (
    <span
      className={cn("absolute inset-x-0 top-(--pad) flex flex-col px-2.5 text-13 leading-snug")}
      style={{ "--pad": `${pad}px`, "--title-lines": titleLines } as CSSProperties}
    >
      <span className="flex items-start gap-1.5">
        <span className={cn("line-clamp-(--title-lines) min-w-0 flex-1 wrap-break-word", titleStyle)}>{signs}{name}</span>
        {corner ? null : marks}
      </span>
      {showTime ? (
        <span className={cn("truncate text-12 tabular-nums", corner && lines === 2 ? "pr-4" : null)}>
          {wide && place && remaining === null ? text.t("block.detail", { time, place }) : time}
        </span>
      ) : null}
      {corner && marks ? (
        <span
          className={cn("absolute top-(--corner)", covered ? "left-2.5" : "right-2.5")}
          style={{ "--corner": `${height - pad - CORNER - Math.min(6, pad + 3)}px` } as CSSProperties}
        >
          {marks}
        </span>
      ) : null}
    </span>
  );
}

/**
 * An event on one line: an all-day bar, a row of the month, a row of the
 * agenda. Like `EventBlock` it fills the button it is in.
 */
export function EventBar({ block, continuesAfter = false, continuesBefore = false, detail, looks, pastShare = 0, room, selected = false, shapeFirst = false, task, text, title }: Content & {
  /** A straight end goes on outside the view, a round one is where the event really ends. */
  continuesAfter?: boolean;
  continuesBefore?: boolean;
  /** At the end of the line, and the first to give way. */
  detail?: string | null;
  /** How much of the bar lies on days that are over, 0 to 1. */
  pastShare?: number;
  room: { width: number };
  /** The month reads down its left edge, so there the shape stands before the title. */
  shapeFirst?: boolean;
}) {
  const parted = pastShare > 0 && pastShare < 1 && !selected && block.kind === "event" && !task;
  const content = (
    <span className={cn("absolute inset-0 flex items-center gap-1.5 text-13 leading-tight", room.width < ONE_SHAPE_BELOW ? "px-1.5" : "px-2.5")}>
      {shapeFirst && block.kind === "event" && !task ? <FirstShape block={block} looks={looks} /> : null}
      <span
        className={cn(
          "min-w-0 flex-1 truncate font-semibold",
          (block.kind === "event" && block.look === "cancelled") || task === "done" ? "line-through" : null,
        )}
      >
        <Signs block={block} task={task} />
        {blockTitle(block, title, text)}
      </span>
      {detail && room.width >= 160 ? <span className="flex-none text-12 tabular-nums">{detail}</span> : null}
      <Marks block={block} looks={looks} selected={selected} singleLine task={task} width={room.width} withoutFirst={shapeFirst && !task} />
    </span>
  );
  return (
    <BlockSurface
      bar
      block={block}
      className={cn(continuesBefore ? "rounded-l-none" : null, continuesAfter ? "rounded-r-none" : null)}
      flat
      looks={looks}
      past={pastShare >= 1}
      selected={selected}
      task={task}
    >
      {parted ? (
        <>
          <span
            className="clip-part absolute inset-0 bg-pigment-past text-pigment-past-ink"
            style={{ "--clip-part": `inset(0 ${(1 - pastShare) * 100}% 0 0)` } as CSSProperties}
          >
            {content}
          </span>
          <span
            className="clip-part absolute inset-0"
            style={{ "--clip-part": `inset(0 0 0 ${pastShare * 100}%)` } as CSSProperties}
          >
            {content}
          </span>
        </>
      ) : content}
    </BlockSurface>
  );
}

/** The fill, the edge and the ink of a block: what it is and when. */
function BlockSurface({ bar = false, block, children, className, flat = false, looks, past, selected = false, task }: {
  bar?: boolean;
  block: Block;
  children: ReactNode;
  className?: string;
  /** Only events in hours have the gradient of what is still to come. */
  flat?: boolean;
  looks: CalendarLooks;
  past?: boolean;
  selected?: boolean;
  task?: TaskCircle;
}) {
  const color = block.kind === "event" ? looks.get(block.calendarID)?.color : undefined;
  const pigment = color === undefined ? undefined : pigmentInTime(color);
  const isPast = past ?? block.phase?.is === "past";
  return (
    <span
      aria-hidden="true"
      className={cn(
        "absolute inset-0 overflow-hidden text-left",
        bar ? "rounded-bar" : "rounded-block",
        surfaceStyle(block, { flat, isPast, selected, task }),
        className,
      )}
      data-block={block.kind === "event" ? block.look : block.kind}
      data-phase={isPast ? "past" : block.phase?.is}
      data-selected={selected || undefined}
      style={{
        "--pigment": pigment?.flat,
        "--pigment-top": pigment?.top,
        "--pigment-bottom": pigment?.bottom,
        "--pigment-past": pigment?.past,
        "--pigment-ink": pigment?.ink,
        "--pigment-past-ink": pigment?.pastInk,
      } as CSSProperties}
    >
      {children}
    </span>
  );
}

function surfaceStyle(block: Block, { flat, isPast, selected, task }: {
  flat: boolean;
  isPast: boolean;
  selected: boolean;
  task?: TaskCircle;
}) {
  if (selected && task) return "bg-primary text-primary-foreground";
  if (selected && block.kind === "event") return "bg-pigment-ink text-pigment dark:bg-pigment-tint dark:text-pigment-ink";
  if (task) return task === "done" ? "bg-row-done text-muted-foreground" : "bg-raised text-foreground";
  if (block.kind === "busy") return "bg-busy-private text-busy-private-foreground";
  if (block.kind === "outside-profile") return "bg-busy-outside text-busy-outside-foreground";
  if (block.look === "invitation") {
    return "border-2 border-dashed border-pigment-ink bg-panel text-pigment-ink dark:border-pigment dark:text-pigment";
  }
  const edge = block.look === "maybe" ? "border-2 border-dashed border-pigment-ink" : null;
  if (isPast || block.look === "cancelled") return cn(edge, "bg-pigment-past text-pigment-past-ink");
  return cn(edge, "text-pigment-ink", flat ? "bg-pigment" : "bg-linear-to-b from-pigment-top to-pigment-bottom");
}

function blockTitle(block: Block, title: string, text: BlockText) {
  return block.kind === "event" ? title
    : block.kind === "busy" ? text.t("block.busy")
    : text.t("block.busyOutside");
}

/** At most one sign stands before a title: I have to decide, or it waits to be sent. */
function Signs({ block, task }: { block: Block; task?: TaskCircle }) {
  const sign = block.kind === "event" ? block.sign : null;
  return (
    <>
      {task ? <TaskCheck className="mr-1.5 inline size-4.5 align-middle" state={task} /> : null}
      {sign === "attention" ? (
        <span className="mr-1 inline-flex size-3.5 items-center justify-center rounded-full bg-pigment-ink align-middle text-11 leading-none font-bold text-pigment">!</span>
      ) : sign === "waiting" ? (
        <CloudUpload className="mr-1 inline align-middle" data-event-saving="" size={13} strokeWidth={2} />
      ) : null}
    </>
  );
}

function FirstShape({ block, looks }: { block: Extract<Block, { kind: "event" }>; looks: CalendarLooks }) {
  const look = looks.get(block.calendarID);
  return look ? <CalendarShape className="opacity-80" shape={look.shape} /> : null;
}

/** The calendars of an event: its own in the ink of the block, the others in
 * their colours on one light pad. */
function Marks({ block, looks, selected = false, singleLine = false, task, width, withoutFirst = false }: {
  block: Block;
  looks: CalendarLooks;
  selected?: boolean;
  singleLine?: boolean;
  task?: TaskCircle;
  width: number;
  withoutFirst?: boolean;
}) {
  if (block.kind !== "event") return null;
  const { first, others, more } = blockMarks(block, { width, singleLine });
  const firstLook = first === null ? undefined : looks.get(first);
  const otherLooks = others.flatMap((id) => looks.get(id) ?? []);
  const isPast = block.phase?.is === "past" || block.look === "cancelled";
  return (
    <span className="flex flex-none items-center gap-1">
      {firstLook && !withoutFirst ? (
        <CalendarShape
          className={task ? undefined : "opacity-80"}
          color={task ? firstLook.color : undefined}
          shape={firstLook.shape}
        />
      ) : null}
      {otherLooks.length > 0 || more > 0 ? (
        <span
          className={cn(
            "flex h-4 items-center gap-1 rounded-bar text-11 font-semibold",
            selected ? "dark:bg-calendar-pad dark:px-0.5"
              : isPast ? "bg-calendar-pad px-0.5 text-pigment-ink dark:bg-transparent dark:px-0 dark:text-current"
              : "bg-calendar-pad px-0.5 text-pigment-ink",
          )}
        >
          {otherLooks.map(({ name, color, shape }) => <CalendarShape color={color} key={name} shape={shape} />)}
          {more > 0 ? `+${more}` : null}
        </span>
      ) : null}
    </span>
  );
}
