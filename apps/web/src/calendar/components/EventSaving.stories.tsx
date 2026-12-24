import type { Meta, StoryObj } from "@storybook/tanstack-react";
import { MUSUBI_CALENDAR_COLORS, type Calendar, type Event } from "@musubi/types";
import { expect, fn } from "storybook/test";
import { DESKTOP_MODES } from "../../../.storybook/modes";
import { fixtureCalendars, fixtureEvents } from "../fixtures";
import { createTimeGeometry, type Density } from "../time-geometry";
import { AgendaView } from "./AgendaView";
import { MonthCalendar } from "./MonthCalendar";
import { MultiWeekCalendar } from "./MultiWeekCalendar";
import { TimeGridView } from "./TimeGridView";

/** One calendar per colour a person can pick, and in each a waiting event of two hours, of 15 minutes, of a whole day and without a title; the first also has one of three days. */
const calendars: Calendar[] = MUSUBI_CALENDAR_COLORS.map(({ hex }, index) => ({
  ...fixtureCalendars[0]!, color: hex, id: `calendar-${index}`, name: `Calendar ${index + 1}`,
}));
const events: Event[] = calendars.flatMap((calendar, index) => {
  const day = (offset: number) => new Date(Date.UTC(2026, 6, 13 + index + offset));
  const at = (hour: number, minute = 0) => new Date(2026, 6, 13 + index, hour, minute);
  const event = {
    ...fixtureEvents[0]!,
    calendars: [calendar.id], color: calendar.color, originCalendarID: calendar.id, isAllDay: false, recurrence: null,
  };
  return [
    { ...event, id: `long-${index}`, title: `Saving ${index + 1}`, start: at(9), end: at(11) },
    { ...event, id: `short-${index}`, title: `Short ${index + 1}`, start: at(8), end: at(8, 15) },
    // The lowest block there is: the end of the day leaves it no room to grow.
    { ...event, id: `last-${index}`, title: `Last ${index + 1}`, start: at(23, 45), end: at(24) },
    { ...event, id: `untitled-${index}`, title: "", start: at(12), end: at(14) },
    { ...event, id: `day-${index}`, title: `Whole day ${index + 1}`, isAllDay: true, start: day(0), end: day(0) },
    ...(index === 0 ? [{ ...event, id: "days", title: "Three days", isAllDay: true, start: day(0), end: day(2) }] : []),
  ];
});
const shared = {
  anchor: new Date(2026, 6, 13), busyEventIds: new Set(events.map(({ id }) => id)), calendars, events,
  getEventMaster: (event: Event) => event, onForkEvent: fn(), onLinkEvent: fn(), onNotice: fn(),
  onRemoveEvent: fn(), onSetAttendance: fn(), onUpdateEvent: fn(), timeFormat: "24h" as const,
  user: { id: "alex", name: "Alex" }, weekStartsOn: "monday" as const,
};

const meta = {
  title: "Calendar/Event being saved",
  parameters: { layout: "fullscreen", chromatic: { modes: DESKTOP_MODES } },
  // Every view says that an event waits, in pixels and in the name of its button,
  // and the titles keep the full contrast that the accessibility check measures.
  play: async ({ canvasElement }) => {
    const waiting = canvasElement.querySelectorAll('button[aria-busy="true"]');
    await expect(waiting.length).toBeGreaterThan(0);
    for (const button of waiting) {
      // In the month the later days of an event show neither its title nor the mark.
      const later = button.hasAttribute("data-continues-before") && !button.querySelector("[data-event-title]")?.textContent;
      const mark = button.querySelector("[data-event-saving]");
      await expect(mark === null).toBe(later);
      // A title clips what stands outside its lines, so its box holds the whole mark.
      const title = mark?.closest("[data-event-title]");
      if (mark && title) await expect(title.getBoundingClientRect().bottom).toBeGreaterThanOrEqual(mark.getBoundingClientRect().bottom);
      await expect(button).toHaveAccessibleName(/, waiting for the server$/);
      for (let node: Element | null = button.querySelector("[data-event-title]"); node; node = node === button ? null : node.parentElement) {
        await expect(getComputedStyle(node).opacity).toBe("1");
        await expect(getComputedStyle(node).animationName).toBe("none");
      }
    }
  },
} satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

const week = (density: Density) => (
  <div className="h-dvh overflow-auto"><TimeGridView {...shared} geometry={createTimeGeometry(density)} view="week" /></div>
);
const days = Array.from({ length: 28 }, (_, index) => new Date(2026, 6, 13 + index));
const weeks = [0, 7, 14, 21].map((start) => days.slice(start, start + 7));

export const Week: Story = { render: () => week("comfortable") };
export const WeekDark: Story = { ...Week, globals: { theme: "dark" } };
export const WeekCompact: Story = { render: () => week("compact") };
export const Month: Story = {
  render: () => <div className="h-dvh"><MonthCalendar {...shared} onMonthChange={fn()} /></div>,
};
export const MonthDark: Story = { ...Month, globals: { theme: "dark" } };
export const MultiWeek: Story = {
  render: () => <div className="h-dvh"><MultiWeekCalendar {...shared} weeks={weeks} /></div>,
};
export const Agenda: Story = {
  render: () => <div className="h-dvh overflow-auto"><AgendaView {...shared} /></div>,
};
export const AgendaDark: Story = { ...Agenda, globals: { theme: "dark" } };
