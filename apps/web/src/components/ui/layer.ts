import { createContext, useContext } from "react";

/**
 * Portals keep React context, so a picker opened inside an elevated dialog
 * knows to paint above it instead of behind it.
 */
export const ElevatedLayerContext = createContext(false);

export function useElevatedLayer() {
  return useContext(ElevatedLayerContext);
}

/**
 * True when focus already sits in another open layer. A surface still playing
 * its exit animation must not pull focus back behind the one that replaced it.
 *
 * The layer underneath is no replacement: Radix parks focus on its container
 * when the surface above disappears, and a `target` inside it still gets focus.
 */
function focusMovedToOpenLayer(closing: EventTarget | null, target: HTMLElement | null | undefined) {
  const active = document.activeElement;
  const layer = active?.closest('[role="dialog"], [role="alertdialog"], [role="menu"]');
  if (layer?.getAttribute("data-state") !== "open" || layer === closing) return false;
  return !(active === layer && target && layer.contains(target));
}

/**
 * True when the person has moved on before a closed surface returns focus,
 * which it does late. The next key then belongs to where they are.
 */
export function focusMovedOn(event: Event, trigger: HTMLElement | null | undefined) {
  const active = document.activeElement;
  return Boolean(trigger && active && !active.contains(trigger) && !(event.currentTarget as Element).contains(active));
}

/**
 * Every surface's `onCloseAutoFocus`. The caller's handler always runs, so what
 * it starts or cleans up on close is never skipped. When focus already belongs
 * to another layer the event arrives there with its default prevented, and a
 * handler that moves focus itself must then leave it alone.
 */
export function closeAutoFocus(
  event: Event,
  onCloseAutoFocus: ((event: Event) => void) | undefined,
  { replaced = false, target }: { replaced?: boolean; target?: HTMLElement | null } = {},
) {
  if (replaced || focusMovedToOpenLayer(event.currentTarget, target)) event.preventDefault();
  onCloseAutoFocus?.(event);
}

/**
 * Focuses the control that a person's next key is meant for, before that key
 * can come. Focus given a frame later would take keys away from where the
 * person has moved, and a choice would be lost. A surface that has just opened
 * has no place yet, so only the scrolling waits for the frame.
 */
export function focusInLayer(control: HTMLElement | null | undefined) {
  if (!control) return;
  control.focus({ preventScroll: true });
  requestAnimationFrame(() => {
    if (document.activeElement === control) control.scrollIntoView?.({ block: "nearest" });
  });
}
