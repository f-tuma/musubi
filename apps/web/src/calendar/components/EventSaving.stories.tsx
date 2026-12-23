import type { Meta, StoryObj } from "@storybook/tanstack-react";
import { MUSUBI_CALENDAR_COLORS, type Calendar, type Event } from "@musubi/types";
import { expect, fn } from "storybook/test";
import { DESKTOP_MODES } from "../../../.storybook/modes";
import { fixtureCalendars, fixtureEvents } from "../fixtures";
import { createTimeGeometry } from "../time-geometry";
import { MonthCalendar } from "./MonthCalendar";
import { TimeGridView } from "./TimeGridView";

/** One calendar per colour a person can pick, and one waiting event in each. */
const calendars: Calendar[] = MUSUBI_CALENDAR_COLORS.map(({ hex }, index) => ({
  ...fixtureCalendars[0]!, color: hex, id: `calendar-${index}`, name: `Calendar ${index + 1}`,
}));
const events: Event[] = calendars.map((calendar, index) => ({
  ...fixtureEvents[0]!,
  calendars: [calendar.id], color: calendar.color, id: `event-${index}`, originCalendarID: calendar.id,
  title: `Saving ${index + 1}`, isAllDay: false, recurrence: null,
  start: new Date(2026, 6, 13 + index, 9), end: new Date(2026, 6, 13 + index, 11),
}));
const shared = {
  anchor: new Date(2026, 6, 13), busyEventIds: new Set(events.map(({ id }) => id)), calendars, events,
  getEventMaster: (event: Event) => event, onForkEvent: fn(), onLinkEvent: fn(), onNotice: fn(),
  onRemoveEvent: fn(), onSetAttendance: fn(), onUpdateEvent: fn(), timeFormat: "24h" as const,
  user: { id: "alex", name: "Alex" }, weekStartsOn: "monday" as const,
};

const meta = {
  title: "Calendar/Event being saved",
  parameters: { layout: "fullscreen", chromatic: { modes: DESKTOP_MODES } },
  // The accessibility check of every story measures the contrast of the titles;
  // it must not depend on the moment of the pulse it falls into.
  play: async ({ canvasElement }) => {
    const waiting = canvasElement.querySelectorAll('button[aria-busy="true"]');
    await expect(waiting.length).toBeGreaterThan(0);
    for (const button of waiting) {
      await expect(button.querySelector("[data-event-saving]")).not.toBeNull();
      for (let node: Element | null = button.querySelector("[data-event-title]"); node; node = node === button ? null : node.parentElement) {
        await expect(getComputedStyle(node).opacity).toBe("1");
        await expect(getComputedStyle(node).animationName).toBe("none");
      }
    }
  },
} satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

export const Week: Story = {
  render: () => <div className="h-dvh overflow-auto"><TimeGridView {...shared} geometry={createTimeGeometry()} view="week" /></div>,
};
export const WeekDark: Story = { ...Week, globals: { theme: "dark" } };
export const Month: Story = {
  render: () => <div className="h-dvh"><MonthCalendar {...shared} onMonthChange={fn()} /></div>,
};
export const MonthDark: Story = { ...Month, globals: { theme: "dark" } };
