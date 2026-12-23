import { emptyState, type Op, type State } from "@musubi/optimistic";
import { renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { EventStore } from "./event-store";
import { useReturnMotion } from "./use-return-motion";

const animate = vi.fn();
let element: HTMLElement;
let publish: (ops: Op[]) => void;
let store: EventStore;
const move = { entity: "event", id: 1, patch: { time: {} }, state: "sending" } as unknown as Op;

function reducedMotion(matches: boolean) {
  vi.stubGlobal("matchMedia", () => ({ addEventListener() {}, matches, removeEventListener() {} }));
}

beforeEach(() => {
  animate.mockReset();
  let state: State = emptyState;
  const listeners = new Set<() => void>();
  store = {
    getSnapshot: () => ({ delivery: undefined, held: new Set(), state }),
    subscribe: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); },
  } as unknown as EventStore;
  publish = (ops) => { state = { ...state, ops }; for (const listener of listeners) listener(); };
  vi.stubGlobal("requestAnimationFrame", (run: () => void) => {
    vi.spyOn(element, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 10, 10));
    run();
  });
  element = document.body.appendChild(document.createElement("div"));
  element.dataset.timeEvent = "event";
  element.animate = animate;
  vi.spyOn(element, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 120, 10, 10));
  reducedMotion(false);
  renderHook(() => useReturnMotion(store));
  publish([move]);
});
afterEach(() => { element.remove(); vi.unstubAllGlobals(); });

it("takes a refused move back from the place where it was seen", () => {
  publish([{ ...move, state: "refused" }]);
  expect(animate).toHaveBeenCalledOnce();
  expect(animate.mock.calls[0]![0][0]).toMatchObject({ transform: "translate(0px, 120px)" });
});

it("does not move a saved change", () => {
  publish([{ ...move, state: "accepted" }]);
  publish([]);
  expect(animate).not.toHaveBeenCalled();
});

it("puts it back without motion when the person asked for less", () => {
  reducedMotion(true);
  publish([{ ...move, state: "refused" }]);
  expect(animate).not.toHaveBeenCalled();
});
