// Generated from locales by `pnpm i18n`. Do not edit.
import source from "../../locales/en/reminders.json";
import { area } from "../area";

export type RemindersTexts = {
  "preset.10": {};
  "preset.30": {};
  "preset.60": {};
  "preset.1440": {};
  "preset.off": {};
  "preset.morning": {};
  "preset.evening": {};
  "custom.hours": { count: number };
  "custom.minutes": { count: number };
  "custom.daysBefore": { days: number | string; time: number | string };
};

export const reminders = area<RemindersTexts>("reminders", source);
