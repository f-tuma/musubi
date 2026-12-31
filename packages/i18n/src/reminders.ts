import { ALL_DAY_OPTIONS, allDayValue, CUSTOM, presetOptions, presetRule, TIMED_OPTIONS, timedValue, type ReminderRule } from "@musubi/types";
import type { RemindersTexts } from "./areas/reminders";
import type { Text } from "./text";

type Kind = "allDay" | "timed";
type Reminders = Text<RemindersTexts>;

/** What a rule without a button says. */
function customLabel(t: Reminders, rule: ReminderRule, kind: Kind) {
  if (kind === "timed") {
    const minutes = rule.minutesBefore ?? 0;
    return minutes % 60 === 0 ? t("custom.hours", { count: minutes / 60 }) : t("custom.minutes", { count: minutes });
  }
  if (!rule.allDay) return t("preset.off");
  const { atMinute, daysBefore } = rule.allDay;
  const time = [Math.floor(atMinute / 60), atMinute % 60].map((part) => String(part).padStart(2, "0")).join(":");
  return daysBefore === 0 ? time : t("custom.daysBefore", { days: daysBefore, time });
}

const valueOf = (rule: ReminderRule, kind: Kind) => (kind === "timed" ? timedValue(rule) : allDayValue(rule));

/** The choices of a reminder control, and one more for a rule that has no button. */
export function reminderOptions(t: Reminders, rule: ReminderRule, kind: Kind): { label: string; value: string }[] {
  const options = (kind === "timed" ? TIMED_OPTIONS : ALL_DAY_OPTIONS).map(({ value }) => ({ label: t(`preset.${value}`), value }));
  return valueOf(rule, kind) === CUSTOM ? [...options, { label: customLabel(t, rule, kind), value: CUSTOM }] : options;
}

/** What a rule says for one kind of event. */
export const reminderLabel = (t: Reminders, rule: ReminderRule, kind: Kind) =>
  reminderOptions(t, rule, kind).find(({ value }) => value === valueOf(rule, kind))?.label ?? t("preset.off");

/** The choices for one calendar. The values are those of `presetOptions` in `@musubi/types`. */
export const calendarReminderOptions = (t: Reminders, own: ReminderRule | undefined) =>
  presetOptions(own).map(({ label, value }) => {
    const kindOf = (rule: ReminderRule) => (rule.minutesBefore === null ? "allDay" : "timed");
    if (value === CUSTOM) return { label: own ? customLabel(t, own, kindOf(own)) : label, value };
    const rule = presetRule(value);
    return { label: rule ? reminderLabel(t, rule, kindOf(rule)) : label, value };
  });
