import { allDayValue, optionsFor, timedValue, type ReminderRule } from "@musubi/types";

/** What a rule says for one kind of event, in the shared wording. */
export function reminderLabel(rule: ReminderRule, kind: "allDay" | "timed") {
  const value = kind === "timed" ? timedValue(rule) : allDayValue(rule);
  return optionsFor(rule, kind).find((option) => option.value === value)?.label ?? "Off";
}
