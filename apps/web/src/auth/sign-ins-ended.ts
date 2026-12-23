import { SIGN_INS_ENDED_COOKIE } from "@musubi/types";
import { useSyncExternalStore } from "react";

const listeners = new Set<() => void>();
// Held from the first read, so the open notice outlives its short cookie.
let held: string | null = null;

function read() {
  held ??= document.cookie.split("; ").find((cookie) => cookie.startsWith(`${SIGN_INS_ENDED_COOKIE}=`))?.slice(SIGN_INS_ENDED_COOKIE.length + 1) ?? null;
  return held;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** What the server said the last sign-in in this browser ended, until it is closed. */
export const useSignInsEnded = () => useSyncExternalStore(subscribe, read, () => null);

/** The person has read it: no later page says it again. */
export function closeSignInsEnded() {
  document.cookie = `${SIGN_INS_ENDED_COOKIE}=; Max-Age=0; Path=/`;
  held = null;
  for (const listener of listeners) listener();
}
