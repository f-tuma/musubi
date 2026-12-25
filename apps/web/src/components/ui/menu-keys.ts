import { type KeyboardEvent, useRef } from "react";

const SEARCH_PAUSE = 1000;

/** Radix's own search: one letter, also repeated, goes on from the current item. */
function match(items: HTMLElement[], current: number, query: string) {
  const search = [...query].every((letter) => letter === query[0]) ? query[0]! : query;
  const from = search.length === 1 ? current + 1 : Math.max(current, 0);
  return [...items.slice(from), ...items.slice(0, from)]
    .find((item) => item.textContent.trim().toLowerCase().startsWith(search));
}

/**
 * Moves through a menu at once. Radix moves focus in a timer, and a key that
 * comes before that timer runs would act on the item the person has left.
 * A key handled here has its default prevented, and Radix then leaves it alone.
 */
export function useMenuKeys(loop = false) {
  const search = useRef({ at: 0, query: "" });

  return (event: KeyboardEvent<HTMLElement>) => {
    const target = event.target as HTMLElement;
    // A submenu's keys pass through its parent menu as well.
    if (event.defaultPrevented || target.closest('[role="menu"]') !== event.currentTarget) return;
    if (event.ctrlKey || event.altKey || event.metaKey) return;
    const items = [...event.currentTarget.querySelectorAll<HTMLElement>('[role^="menuitem"]:not([data-disabled])')];
    const current = items.indexOf(target);

    if (event.key.length === 1) {
      const now = performance.now();
      const query = now - search.current.at < SEARCH_PAUSE ? search.current.query : "";
      if (event.key === " " && !query) return;
      search.current = { at: now, query: query + event.key.toLowerCase() };
      event.preventDefault();
      match(items, current, search.current.query)?.focus();
      return;
    }

    if (current < 0 || event.shiftKey) return;
    const last = items.length - 1;
    let next: number;
    if (event.key === "ArrowDown") next = current === last && loop ? 0 : current + 1;
    else if (event.key === "ArrowUp") next = current === 0 && loop ? last : current - 1;
    else if (event.key === "Home" || event.key === "PageUp") next = 0;
    else if (event.key === "End" || event.key === "PageDown") next = last;
    else return;
    event.preventDefault();
    items[next]?.focus();
  };
}
