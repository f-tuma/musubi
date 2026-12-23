import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rememberEventPlace, returnFocusToEvent, useEventReturnFocus } from "~/calendar/event-focus";

type Shown = { id: string; day: string; version?: number };

function Calendar({ days, events, settled }: { days: string[]; events: Shown[]; settled: boolean }) {
  useEventReturnFocus(settled);
  return (
    <div data-calendar-area tabIndex={-1}>
      {days.map((day) => (
        <div data-day-key={day} key={day} tabIndex={-1}>
          {events
            .filter((event) => event.day === day)
            .map((event) => (
              <button data-calendar-event={event.id} key={`${event.id}:${event.version ?? 0}`} type="button">
                {event.id}
              </button>
            ))}
        </div>
      ))}
    </div>
  );
}

const days = ["2026-07-07", "2026-07-08", "2026-07-09"];

function show(events: Shown[], { settled = true, shownDays = days } = {}) {
  const element = (next: Shown[], ready: boolean) => <Calendar days={shownDays} events={next} settled={ready} />;
  const view = render(element(events, settled));
  return { update: (next: Shown[], ready: boolean) => view.rerender(element(next, ready)) };
}

function focused() {
  const active = document.activeElement as HTMLElement;
  return active.dataset.calendarEvent ?? active.dataset.dayKey ?? (active.hasAttribute("data-calendar-area") ? "area" : active.tagName);
}

describe("event focus return", () => {
  beforeEach(() => {
    // jsdom has no layout, so every element would count as hidden.
    vi.spyOn(Element.prototype, "getClientRects").mockReturnValue([new DOMRect()] as unknown as DOMRectList);
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("focuses the event where it is now", () => {
    show([{ id: "a", day: "2026-07-07" }, { id: "b", day: "2026-07-09" }]);
    returnFocusToEvent("b", "2026-07-07");
    expect(focused()).toBe("b");
  });

  it("focuses the occurrence that was opened, not the first of the series", () => {
    show([{ id: "s_1", day: "2026-07-07" }, { id: "s_2", day: "2026-07-08" }]);
    rememberEventPlace("s", "s_2", "2026-07-08", null);
    returnFocusToEvent("s", "2026-07-07");
    expect(focused()).toBe("s_2");
  });

  it("focuses the nearest occurrence when the opened one is gone", () => {
    show([{ id: "s_1", day: "2026-07-07" }, { id: "s_3", day: "2026-07-09" }, { id: "other", day: "2026-07-08" }]);
    rememberEventPlace("s", "s_gone", "2026-07-09", null);
    returnFocusToEvent("s", "2026-07-07");
    expect(focused()).toBe("s_3");
  });

  it("does not take a longer id for the same series", () => {
    show([{ id: "ab", day: "2026-07-08" }]);
    returnFocusToEvent("a", "2026-07-08");
    expect(focused()).toBe("2026-07-08");
  });

  it("focuses the day of a deleted event", () => {
    show([{ id: "other", day: "2026-07-07" }]);
    returnFocusToEvent("deleted", "2026-07-08");
    expect(focused()).toBe("2026-07-08");
  });

  it("focuses the nearest event when the day is off screen", () => {
    show([{ id: "far", day: "2026-07-07" }, { id: "near", day: "2026-07-09" }]);
    returnFocusToEvent("moved", "2026-08-20");
    expect(focused()).toBe("near");
  });

  it("focuses the calendar when there is nothing in it", () => {
    show([], { shownDays: [] });
    returnFocusToEvent("moved", "2026-08-20");
    expect(focused()).toBe("area");
  });

  it("follows the event through a reload that replaces its element", () => {
    const view = show([{ id: "a", day: "2026-07-07" }], { settled: false });
    returnFocusToEvent("a", "2026-07-07");
    expect(focused()).toBe("a");
    view.update([{ id: "a", day: "2026-07-09", version: 2 }], false);
    expect(focused()).toBe("a");
    view.update([{ id: "a", day: "2026-07-09", version: 3 }], true);
    expect(focused()).toBe("a");
  });

  it("waits for an event that the calendar has not loaded yet", () => {
    const view = show([], { settled: false });
    returnFocusToEvent("new", "2026-08-20");
    expect(focused()).toBe("BODY");
    view.update([{ id: "new", day: "2026-07-08" }], true);
    expect(focused()).toBe("new");
  });

  it("leaves the focus where the person moved it", () => {
    const view = show([{ id: "a", day: "2026-07-07" }, { id: "b", day: "2026-07-08" }], { settled: false });
    returnFocusToEvent("a", "2026-07-07");
    act(() => document.querySelector<HTMLElement>('[data-calendar-event="b"]')!.focus());
    view.update([{ id: "a", day: "2026-07-09", version: 2 }, { id: "b", day: "2026-07-08" }], false);
    expect(focused()).toBe("b");
    view.update([{ id: "a", day: "2026-07-09", version: 3 }], true);
    expect(focused()).toBe("BODY");
  });
});
