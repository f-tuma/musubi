import type { CaldavConnectedAccount } from "@musubi/types";
import { useSyncExternalStore } from "react";
import { getServerOrigin } from "~/api/query-keys";

/** The calendars of one CalDAV account that were not read. `failed` when a
 * read failed, which Try again can repeat; otherwise Musubi may not read them,
 * which only the sharing at the provider changes. */
export type CaldavUnread = { account: CaldavConnectedAccount; failed: boolean };

// One entry per account and person on this page. Entries outlive the settings
// dialog, and an account keeps its entry until a read of it says what is left.
const lists = new Map<string, readonly CaldavUnread[]>();
const listeners = new Set<() => void>();
const none: readonly CaldavUnread[] = [];

const keyOf = (userId: string) => `${getServerOrigin()}\n${userId}`;

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Puts the account's entry in place of the one it had, or removes it when nothing is left. */
export function setCaldavUnread(userId: string, accountId: string, entry: CaldavUnread | undefined) {
  const key = keyOf(userId);
  const list = lists.get(key) ?? none;
  const others = list.filter((item) => item.account.id !== accountId);
  const at = list.findIndex((item) => item.account.id === accountId);
  const next = !entry ? others : at === -1 ? [...others, entry] : [...others.slice(0, at), entry, ...others.slice(at)];
  if (next.length) lists.set(key, next);
  else lists.delete(key);
  for (const listener of listeners) listener();
}

export function useCaldavUnread(userId: string): readonly CaldavUnread[] {
  const key = keyOf(userId);
  const snapshot = () => lists.get(key) ?? none;
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
