// Generated from locales by `pnpm i18n`. Do not edit.
import source from "../../locales/en/frame.json";
import { area } from "../area";

export type FrameTexts = {
  "tab.calendar": {};
  "tab.tasks": {};
  "add.event": {};
  "add.task": {};
  "account": {};
  "settings": {};
  "back": {};
  "close": {};
  "title.calendarHint": {};
  "title.tasksHint": {};
  "title.tasks": {};
  "title.period": { first: number | string; last: number | string };
  "view.label": {};
  "view.day": {};
  "view.week": {};
  "view.month": {};
  "view.agenda": {};
  "month.previous": {};
  "month.next": {};
  "month.today": {};
  "month.todayDay": { day: number | string };
  "calendars.title": {};
  "calendars.lists": {};
  "calendars.sync": {};
  "calendars.off": {};
  "calendars.onlyThis": {};
  "calendars.readOnly": {};
  "calendars.showAll": {};
  "calendars.inProfile": { count: number };
  "calendars.none": {};
  "calendars.noLists": {};
  "calendars.manage": {};
  "profile.label": {};
  "profile.changed": { name: number | string };
  "profile.revert": {};
  "profile.save": {};
  "profile.saveFailed": {};
  "profile.conflict": {};
};

export const frame = area<FrameTexts>("frame", source);
