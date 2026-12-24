import type { CaldavConnectedAccount } from "@musubi/types";
import { useSyncExternalStore } from "react";
import { getServerOrigin } from "~/api/query-keys";

// The CalDAV accounts of this page whose calendars were not all read, one
// entry per account and person. They outlive the settings dialog, and an
// account keeps its entry until a read of it says what is left.
const lists = new Map<string, readonly CaldavConnectedAccount[]>();
const listeners = new Set<() => void>();
const none: readonly CaldavConnectedAccount[] = [];

const keyOf = (userId: string) => `${getServerOrigin()}\n${userId}`;

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function write(userId: string, change: (list: readonly CaldavConnectedAccount[]) => readonly CaldavConnectedAccount[]) {
  const key = keyOf(userId);
  const next = change(lists.get(key) ?? none);
  if (next.length) lists.set(key, next);
  else lists.delete(key);
  for (const listener of listeners) listener();
}

/** Puts the account's list in place of the one it had, or removes it when nothing is left. */
export function setCaldavUnread(userId: string, accountId: string, account: CaldavConnectedAccount | undefined) {
  write(userId, (list) => {
    const others = list.filter((entry) => entry.id !== accountId);
    if (!account) return others;
    const at = list.findIndex((entry) => entry.id === accountId);
    return at === -1 ? [...others, account] : [...others.slice(0, at), account, ...others.slice(at)];
  });
}

export function useCaldavUnread(userId: string): readonly CaldavConnectedAccount[] {
  const key = keyOf(userId);
  const snapshot = () => lists.get(key) ?? none;
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
