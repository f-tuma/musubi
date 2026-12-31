import assert from "node:assert/strict";
import { test } from "node:test";
import { optionsFor, presetOptions, providerDisplayName, type ReminderRule } from "@musubi/types";
import { reminders } from "./areas/reminders";
import { loadLanguage } from "./load";
import { providerName } from "./providers";
import { calendarReminderOptions, reminderLabel, reminderOptions } from "./reminders";
import { textFor } from "./text";

const RULES: ReminderRule[] = [
  ...[null, 0, 7, 10, 30, 60, 120, 1440, 2880].map((minutesBefore) => ({ allDay: null, minutesBefore })),
  ...[{ atMinute: 540, daysBefore: 0 }, { atMinute: 1080, daysBefore: 1 }, { atMinute: 485, daysBefore: 0 }, { atMinute: 600, daysBefore: 3 }]
    .map((allDay) => ({ allDay, minutesBefore: null })),
];

// The calendar still reads its labels from @musubi/types. Until it reads them
// here, both have to say the same.
test("the English labels are the ones the unconverted screens show", () => {
  const t = textFor("en", reminders);
  for (const rule of RULES) {
    for (const kind of ["allDay", "timed"] as const) assert.deepEqual(reminderOptions(t, rule, kind), optionsFor(rule, kind));
    assert.deepEqual(calendarReminderOptions(t, rule), presetOptions(rule));
  }
  assert.deepEqual(calendarReminderOptions(t, undefined), presetOptions(undefined));
  for (const provider of ["google", "microsoft", "caldav", "musubi"]) {
    for (const serverUrl of [undefined, "https://caldav.icloud.com", "https://dav.example.com/x"]) {
      assert.equal(providerName("en", { provider, serverUrl }), providerDisplayName({ provider, serverUrl }));
    }
  }
});

test("another language keeps the values and changes the labels", async () => {
  await loadLanguage("cs");
  const t = textFor("cs", reminders);
  const rule = { allDay: { atMinute: 600, daysBefore: 3 }, minutesBefore: null };
  assert.equal(reminderLabel(t, rule, "allDay"), "3 d předem, 10:00");
  assert.deepEqual(calendarReminderOptions(t, undefined).at(-1), { label: "Večer předem", value: "Evening before" });
  assert.equal(providerName("cs", { provider: "caldav", serverUrl: "https://dav.example.com" }), "server CalDAV");
});
