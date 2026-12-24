import { emptyState, reduce, type Document, type Event, type Ports, type Request, type State } from "./machine";

/** What one request came back with. */
export type Answer =
  /** `document` is the saved document when the server returned it. */
  | Readonly<{ document?: Document; rev: number; type: "accepted" }>
  | Readonly<{ current: Document; type: "conflicted" }>
  | Readonly<{ reason: string; type: "refused" }>
  | Readonly<{ retryAt?: number; type: "lost"; waitsUntil?: number }>;

export type QueuePorts = Ports & Readonly<{
  /** Milliseconds that never go back, from any start. `now` follows the device's clock, which can be set. */
  elapsed: () => number;
  /** A failure of the program itself, never of the network. */
  report: (error: unknown) => void;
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

/** Runs the machine's effects. Events given together are one notification. */
export function createQueue(ports: QueuePorts): Queue {
  const listeners = new Set<() => void>();
  let state = emptyState;
  let stopped = false;
  let cancelWake: (() => void) | undefined;
  let ahead = ports.now() - ports.elapsed();

  /** A clock set back is told before anything else. One that jumps ahead, or a sleep, only ends pauses. */
  function clockSetBack(): Event[] {
    const next = ports.now() - ports.elapsed();
    const by = Math.floor(ahead - next);
    ahead = by > 0 ? ahead - by : Math.max(ahead, next);
    return by > 0 ? [{ by, type: "clock-set-back" }] : [];
  }

  function dispatch(...events: readonly Event[]) {
    if (stopped) return "the queue is stopped";
    const before = state;
    const requests: Request[] = [];
    let rejected: string | null = null;
    for (const event of [...clockSetBack(), ...events]) {
      const step = reduce(state, event, ports);
      state = step.state;
      rejected ??= step.rejected;
      for (const effect of step.effects) {
        if (effect.type === "send") {
          requests.push(effect.request);
        } else {
          cancelWake?.();
          cancelWake = ports.wake(effect.at, () => dispatch({ type: "wake" }));
        }
      }
    }
    if (state !== before) for (const listener of listeners) listener();
    for (const request of requests) void send(request);
    return rejected;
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
      ? dispatch(
        { key, rev: answer.rev, type: "accepted" },
        ...(answer.document ? [{ document: answer.document, entity: request.entity, type: "observed" } as const] : []),
      )
      : dispatch({ ...answer, key });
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
