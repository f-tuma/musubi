import { unsaved } from "@musubi/optimistic";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { idleSnapshot, type ChangeSnapshot } from "./change-store";
import { getEventStore } from "./event-store";
import { getTaskStore } from "./task-store";

/** Most answers come sooner; a mark before this would only blink. */
const SLOW_MS = 1_000;

const never = () => () => undefined;
const empty = () => idleSnapshot;

type Readable = { getSnapshot: () => ChangeSnapshot; subscribe: (listener: () => void) => () => void };

function useChangeStore<S extends Readable>(get: (queryClient: QueryClient, userId: string) => S, userId: string) {
  const queryClient = useQueryClient();
  const store = typeof window === "undefined" ? undefined : get(queryClient, userId);
  const snapshot = useSyncExternalStore(store?.subscribe ?? never, store?.getSnapshot ?? empty, empty);
  return useMemo(() => ({ snapshot, store }), [snapshot, store]);
}

export const useEventStore = (userId: string) => useChangeStore(getEventStore, userId);
export const useTaskStore = (userId: string) => useChangeStore(getTaskStore, userId);

/**
 * Items whose change has been on its way for longer than a moment, and the one
 * that is shown only after the server's answer.
 */
export function useWaiting({ state }: ChangeSnapshot, awaited?: string): ReadonlySet<string> {
  const [now, setNow] = useState(0);
  const waiting = useMemo(() => unsaved(state), [state]);
  const next = Math.min(...waiting.map((op) => op.since + SLOW_MS).filter((at) => at > now));
  useEffect(() => {
    if (!Number.isFinite(next)) return;
    const timer = window.setTimeout(() => setNow(Math.max(Date.now(), next)), Math.max(0, next - Date.now()));
    return () => window.clearTimeout(timer);
  }, [next]);
  return useMemo(() => {
    const ids = waiting.filter((op) => op.since + SLOW_MS <= now).map((op) => op.entity);
    return new Set(awaited ? [...ids, awaited] : ids);
  }, [awaited, now, waiting]);
}

/** Is this event, or the series this occurrence belongs to, waiting? */
export function isWaiting(ids: ReadonlySet<string> | undefined, event: { id: string }) {
  return ids !== undefined && (ids.has(event.id) || ids.has(event.id.replace(/_\d+$/, "")));
}
