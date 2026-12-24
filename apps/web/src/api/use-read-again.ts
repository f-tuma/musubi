import { useEffect, useRef, useState } from "react";
import { reconnectDelay } from "./backoff";

type FailedReads = Readonly<{
  /** Some of the reads are on their way. */
  fetching: boolean;
  /** What to tell the person while a read has failed. */
  problem: string | undefined;
  /** Reads everything again. Keep it stable: a new one starts the pause anew. */
  read: () => void;
  /** When the server asked to be tried again, in epoch milliseconds. */
  retryAt: number | undefined;
}>;

/**
 * Reads again by itself until nothing fails, with the pauses of the server
 * stream. Returns the problem of the last finished read, so that the message
 * stays while the next one is on its way.
 */
export function useReadAgain({ fetching, problem, read, retryAt = 0 }: FailedReads) {
  const [told, setTold] = useState(problem);
  if (!fetching && told !== problem) setTold(problem);

  const attempt = useRef(0);
  const failed = problem !== undefined;
  useEffect(() => {
    if (fetching) return;
    if (!failed) {
      attempt.current = 0;
      return;
    }
    attempt.current += 1;
    const timer = setTimeout(read, Math.max(reconnectDelay(attempt.current), retryAt - Date.now()));
    return () => clearTimeout(timer);
  }, [failed, fetching, read, retryAt]);

  return told;
}
