import { useEffect, useRef, useState } from "react";
import { reconnectDelay } from "./backoff";
import type { ReadProblem } from "./failed-read";

type FailedReads = Readonly<{
  /** Some of the reads are on their way. */
  fetching: boolean;
  /** What to tell the person while a read has failed. */
  problem: ReadProblem | undefined;
  /** Reads everything again. Keep it stable: a new one starts the pause anew. */
  read: () => void;
  /** When the server asked to be tried again, in epoch milliseconds. */
  retryAt: number | undefined;
}>;

/**
 * Reads again by itself until nothing fails, with the pauses of the server
 * stream, except when only a reload of the page can help. Returns the problem of
 * the last finished read, so that the message stays while the next one is on its
 * way.
 */
export function useReadAgain({ fetching, problem, read, retryAt = 0 }: FailedReads) {
  const [told, setTold] = useState(problem);
  if (!fetching && told !== problem) setTold(problem);

  const attempt = useRef(0);
  const failed = problem !== undefined;
  const reload = problem?.reload ?? false;
  useEffect(() => {
    if (fetching) return;
    if (!failed) {
      attempt.current = 0;
      return;
    }
    if (reload) return;
    attempt.current += 1;
    const timer = setTimeout(read, Math.max(reconnectDelay(attempt.current), retryAt - Date.now()));
    return () => clearTimeout(timer);
  }, [failed, fetching, read, reload, retryAt]);

  return told;
}
