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
 */
function focusMovedToOpenLayer(closing: EventTarget | null) {
  const layer = document.activeElement?.closest('[role="dialog"], [role="alertdialog"], [role="menu"]');
  return layer?.getAttribute("data-state") === "open" && layer !== closing;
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
  replaced = false,
) {
  if (replaced || focusMovedToOpenLayer(event.currentTarget)) event.preventDefault();
  onCloseAutoFocus?.(event);
}
