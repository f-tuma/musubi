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
export function focusMovedToOpenLayer(closing: EventTarget | null) {
  const layer = document.activeElement?.closest('[role="dialog"], [role="alertdialog"]');
  return layer?.getAttribute("data-state") === "open" && layer !== closing;
}
