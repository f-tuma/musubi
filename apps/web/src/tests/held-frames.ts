import { act } from "@testing-library/react";
import { vi } from "vitest";

/**
 * Holds every animation frame until the test draws one, so a test decides
 * which keys come before the frame. Undo it with `vi.unstubAllGlobals()`.
 */
export function holdFrames() {
  const held = new Map<number, FrameRequestCallback>();
  let last = 0;
  vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) => {
    held.set(++last, run);
    return last;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => { held.delete(id); });
  return function drawFrame() {
    const due = [...held.values()];
    held.clear();
    act(() => { for (const run of due) run(performance.now()); });
  };
}
