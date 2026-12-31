import type { Span } from "./days";
import { takesTime, type BlockEvent, type EventFacts } from "./event-block";

/** `unknown` is time whose events are not loaded. It is never offered as free. */
export type TimeSpan = Span & { kind: "free" | "busy" | "unknown" };

/** Joins spans that touch or overlap. One without length takes no time. */
export function joinSpans(spans: readonly Span[]): Span[] {
  const joined: Span[] = [];
  for (const span of [...spans].sort((a, b) => a.start - b.start)) {
    if (!Number.isFinite(span.start) || !Number.isFinite(span.end)) throw new RangeError("A span needs two valid times");
    if (span.end <= span.start) continue;
    const last = joined[joined.length - 1];
    if (last && span.start <= last.end) last.end = Math.max(last.end, span.end);
    else joined.push({ start: span.start, end: span.end });
  }
  return joined;
}

/** When the viewer's time is taken. Pass every loaded event, also of calendars
 * that are off or outside the profile: what is shown and what takes time differ. */
export function busySpans<E extends BlockEvent>(
  events: readonly E[],
  takesMyTime: ReadonlySet<string>,
  answerOf: (event: E) => EventFacts["answer"] = () => "accepted",
): Span[] {
  return joinSpans(events
    .filter(event => takesTime(event, takesMyTime, answerOf(event)))
    .map(event => ({ start: event.start.getTime(), end: event.end.getTime() })));
}

/**
 * Where everything that takes the viewer's time is loaded: what the loaded
 * ranges of all those calendars have in common. A calendar without an entry is
 * not loaded, so then nothing is known. This is the `known` of `freeTime`.
 */
export function knownTime(
  range: Span,
  takesMyTime: ReadonlySet<string>,
  loaded: ReadonlyMap<string, readonly Span[]>,
): Span[] {
  let known: Span[] = [range];
  for (const calendarID of takesMyTime) {
    const spans = joinSpans(loaded.get(calendarID) ?? []);
    known = known.flatMap(one => spans.map(two => ({ start: Math.max(one.start, two.start), end: Math.min(one.end, two.end) })))
      .filter(span => span.start < span.end);
  }
  return known;
}

/**
 * Splits a range into free, busy and unknown time, in order and without gaps.
 * `known` comes from `knownTime`;
 * anything outside it is unknown, unless something there is already busy.
 */
export function freeTime(range: Span, busy: readonly Span[], known: readonly Span[]): TimeSpan[] {
  const taken = joinSpans(busy), loaded = joinSpans(known);
  const edges = [range, ...taken, ...loaded].flatMap(span => [span.start, span.end])
    .filter(edge => edge >= range.start && edge <= range.end)
    .sort((a, b) => a - b);
  const within = (spans: readonly Span[], at: number) => spans.some(span => span.start <= at && at < span.end);
  const result: TimeSpan[] = [];
  for (let index = 1; index < edges.length; index++) {
    const start = edges[index - 1], end = edges[index];
    if (start === end) continue;
    const kind = within(taken, start) ? "busy" : within(loaded, start) ? "free" : "unknown";
    const last = result[result.length - 1];
    if (last?.kind === kind) last.end = end;
    else result.push({ kind, start, end });
  }
  return result;
}

/** Busy blocks outside the profile that follow one another make one block. */
export function joinOutsideProfile<T extends Span>(blocks: readonly T[]): (Span & { items: T[] })[] {
  return joinSpans(blocks).map(span => ({
    ...span,
    items: blocks.filter(block => block.end > block.start && block.start >= span.start && block.end <= span.end),
  }));
}
