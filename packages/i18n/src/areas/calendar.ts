// Generated from locales by `pnpm i18n`. Do not edit.
import source from "../../locales/en/calendar.json";
import { area } from "../area";

export type CalendarTexts = {
  "block.busy": {};
  "block.busyOutside": {};
  "block.remaining": { time: number | string };
  "block.until": { day: number | string };
  "block.more": { count: number };
  "block.detail": { place: number | string; time: number | string };
  "label.event": { calendar: number | string; title: number | string; when: number | string };
  "label.eventWithState": { calendar: number | string; state: number | string; title: number | string; when: number | string };
  "label.task": { calendar: number | string; title: number | string; when: number | string };
  "label.taskWithState": { calendar: number | string; state: number | string; title: number | string; when: number | string };
  "label.busy": { when: number | string };
  "label.busyOutside": { when: number | string };
  "state.invitation": {};
  "state.maybe": {};
  "state.cancelled": {};
  "state.attention": {};
  "state.waiting": {};
  "state.done": {};
  "state.started": {};
  "state.running": {};
  "state.past": {};
  "time.allDay": {};
  "time.range": { end: number | string; start: number | string };
  "time.minutes": { count: number };
  "time.hours": { count: number };
  "time.hoursMinutes": { hours: number | string; minutes: number | string };
};

export const calendar = area<CalendarTexts>("calendar", source);
