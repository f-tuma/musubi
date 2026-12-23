import { isActive } from "@musubi/optimistic";
import { useEffect } from "react";
import type { EventStore } from "./event-store";

const RETURN_MS = 180;

/** The one block of an event. An event in several pieces has no single path. */
function block(id: string): HTMLElement | undefined {
  const blocks = [...document.querySelectorAll<HTMLElement>("[data-time-event], [data-event-id]")]
    .filter(({ dataset }) => dataset.timeEvent === id || dataset.eventId === id);
  return blocks.length === 1 ? blocks[0] : undefined;
}

/**
 * A move that was not saved travels back from where the person sees it. The
 * calendar is already right in the first frame; only the picture catches up.
 */
export function useReturnMotion(store: EventStore | undefined) {
  useEffect(() => {
    if (!store) return;
    let known = store.getSnapshot().state;
    return store.subscribe(() => {
      const { state } = store.getSnapshot();
      const wasActive = new Set(known.ops.filter(isActive).map((op) => op.id));
      known = state;
      if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
      for (const op of state.ops) {
        if (!wasActive.has(op.id) || isActive(op) || !op.patch || !("time" in op.patch)) continue;
        // Subscribers run before the render that takes the change away.
        const from = block(op.entity)?.getBoundingClientRect();
        if (from) requestAnimationFrame(() => travel(op.entity, from));
      }
    });
  }, [store]);
}

function travel(id: string, from: DOMRect) {
  const element = block(id);
  if (!element?.animate) return;
  const to = element.getBoundingClientRect();
  const x = from.left - to.left;
  const y = from.top - to.top;
  if (!x && !y) return;
  element.animate(
    [{ transform: `translate(${x}px, ${y}px)`, zIndex: 40 }, { transform: "none", zIndex: 40 }],
    { duration: RETURN_MS, easing: "cubic-bezier(.2,.8,.2,1)" },
  );
}
