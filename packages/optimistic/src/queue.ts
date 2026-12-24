import { emptyState, reduce, type Document, type Event, type Ports, type Request, type State } from "./machine";
import { retryDelay } from "./retry";

/** What one request came back with. */
export type Answer =
  /** `document` is the saved document when the server returned it. */
  | Readonly<{ document?: Document; rev: number; type: "accepted" }>
  | Readonly<{ current: Document; reason?: string; type: "conflicted" }>
  | Readonly<{ reason: string; type: "refused" }>
  | Readonly<{ retryAt?: number; type: "lost"; waitsUntil?: number }>;

export type QueuePorts = Ports & Readonly<{
  /** The state to go on from. */
  initial?: State;
  /** Milliseconds that never go back, from any start. `now` follows the device's clock, which can be set. */
  elapsed: () => number;
  /** A failure of the program itself, never of the network. */
  report: (error: unknown) => void;
  /**
   * Called with the next state before anything shows it or is sent for it. When
   * it throws, a person's change is not made and `dispatch` throws the same. An
   * answer still counts, but nothing more is sent until a later try to save.
   */
  save?: (state: State) => void;
  send: (request: Request) => Promise<Answer>;
  /** Call back at a time; returns how to cancel it. */
  wake: (at: number, run: () => void) => () => void;
}>;

export type Queue = Readonly<{
  /** Returns why the event did not apply, or null. */
  dispatch: (...events: readonly Event[]) => string | null;
  getState: () => State;
  /** Stop timers and ignore answers that are still on their way. */
  stop: () => void;
  subscribe: (listener: () => void) => () => void;
}>;

/** What a failed save counts as: the next try comes after about a minute. */
const SAVE_FAILURES = 5;

/**
 * Two clocks never run quite alike: time sync slows one down a little, all the
 * time. Only when they are this far apart was one set back, which moves every
 * change. Until then a pause can be off by less than this, except that a time
 * the server named never comes early by it.
 */
const DRIFT_MS = 1_000;

/** Runs the machine's effects. Events given together are one notification. */
export function createQueue(ports: QueuePorts): Queue {
  const listeners = new Set<() => void>();
  let state = ports.initial ?? emptyState;
  let stopped = false;
  let cancelWake: (() => void) | undefined;
  let ahead = ports.now() - ports.elapsed();

  /** `ahead` belongs to `next`: what was not taken over is told again. */
  type Run = Readonly<{ ahead: number; next: State; rejected: string | null; requests: readonly Request[]; wakes: readonly number[] }>;

  function run(from: State, events: readonly Event[]): Run {
    let next = from;
    let rejected: string | null = null;
    // A clock set back is told before anything else. One that jumps ahead, or a sleep, only ends pauses.
    const seen = ports.now() - ports.elapsed();
    const by = Math.floor(ahead - seen);
    // A time that the server names is only right on the clock as it is now, and what
    // the machine would move by itself must not be counted here again later.
    const isExact = events.some(event => event.type === "lost" && (event.retryAt !== undefined || event.waitsUntil !== undefined))
      || from.ops.some(op => op.restsFrom > ports.now());
    const isSetBack = by >= (isExact ? 1 : DRIFT_MS);
    const told: Event[] = isSetBack ? [{ by, type: "clock-set-back" }] : [];
    const requests: Request[] = [];
    const wakes: number[] = [];
    for (const event of [...told, ...events]) {
      const step = reduce(next, event, ports);
      next = step.state;
      rejected ??= step.rejected;
      for (const effect of step.effects) {
        if (effect.type === "send") requests.push(effect.request);
        else wakes.push(effect.at);
      }
    }
    return { ahead: isSetBack ? ahead - by : Math.max(ahead, seen), next, rejected, requests, wakes };
  }

  function commit({ next, rejected, requests, wakes, ...run }: Run) {
    const changed = next !== state;
    ahead = run.ahead;
    state = next;
    for (const at of wakes) {
      cancelWake?.();
      cancelWake = ports.wake(at, () => unasked({ type: "wake" }));
    }
    if (changed) for (const listener of listeners) listener();
    for (const request of requests) void send(request);
    return rejected;
  }

  function dispatch(...events: readonly Event[]) {
    if (stopped) return "the queue is stopped";
    const done = run(state, events);
    if (done.next !== state) ports.save?.(done.next);
    return commit(done);
  }

  /** For events that no caller waits for: an answer, or a time that came. */
  function unasked(...events: readonly Event[]) {
    const done = run(state, events);
    try {
      if (done.next !== state) ports.save?.(done.next);
    } catch (error) {
      ports.report(error);
      const answered = run({ ...state, paused: true }, events.filter(({ type }) => type !== "wake"));
      const again = ports.now() + Math.ceil(retryDelay(SAVE_FAILURES, ports.random()));
      return commit({ ...answered, wakes: [Math.max(again, ...answered.wakes)] });
    }
    return commit(done);
  }

  async function send(request: Request) {
    let answer: Answer;
    try {
      answer = await ports.send(request);
    } catch (error) {
      // Nothing is known about the request, which is what "lost" means.
      ports.report(error);
      answer = { type: "lost" };
    }
    if (stopped) return;
    const { key } = request;
    const rejected = answer.type === "accepted"
      ? unasked(
        { key, rev: answer.rev, type: "accepted" },
        ...(answer.document ? [{ document: answer.document, entity: request.entity, type: "observed" } as const] : []),
      )
      : unasked({ ...answer, key });
    if (rejected) ports.report(new Error(`An answer did not fit its change: ${rejected}`));
  }

  return {
    dispatch,
    getState: () => state,
    stop() {
      stopped = true;
      cancelWake?.();
      listeners.clear();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
