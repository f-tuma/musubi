import type { CardMode } from "@musubi/people/react";
import { useEffect, useRef, useState } from "react";

/** The keyboard stands on nothing the viewer can see. */
export const isLost = (element: Element | null) => element === null || element === document.body || !element.checkVisibility();

/**
 * Keeps the keyboard somewhere sensible when what it stood on goes away: a
 * closed form gives it to Edit, a card opened over the list to Back, and a
 * closed card to its row.
 */
export function usePeopleFocus(openID: string | null, mode: CardMode) {
  const plane = useRef<HTMLDivElement>(null);
  const lastID = useRef(openID), lastMode = useRef(mode);
  // The place to return to is asked for at the moment a dialog closes.
  const [home] = useState(() => {
    let before: HTMLElement | null = null;
    const find = (query: string) => [...(plane.current?.querySelectorAll<HTMLElement>(query) ?? [])].find(element => element.checkVisibility()) ?? null;
    return {
      remember: (element: HTMLElement) => { before = element; },
      get current() {
        if (before?.isConnected && before.checkVisibility()) return before;
        const row = lastID.current === null ? null : find(`[data-person="${CSS.escape(lastID.current)}"]`);
        return find("[data-people-home]") ?? row ?? find('[data-person][tabindex="0"]');
      },
    };
  });
  useEffect(() => {
    const isSame = lastID.current === openID && lastMode.current === mode;
    lastMode.current = mode;
    if (openID !== null) lastID.current = openID;
    if (!isSame && mode === "card" && isLost(document.activeElement)) home.current?.focus();
  }, [home, mode, openID]);
  return { home, plane };
}
