import { reminders as remindersArea } from "@musubi/i18n/areas/reminders";
import { settings as settingsArea } from "@musubi/i18n/areas/settings";
import { useText } from "@musubi/i18n/react";
import { reminderOptions } from "@musubi/i18n/reminders";
import {
  allDayValue,
  DEFAULT_NOTIFICATION_EMAILS,
  DEFAULT_REMINDER_RULE,
  timedValue,
  withAllDay,
  withTimed,
  type ReminderRule,
} from "@musubi/types";
import { useState } from "react";
import type { ReminderControl } from "~/calendar/reminder-control";
import { Button } from "~/components/ui/button";
import { InlineError } from "~/components/ui/inline-error";
import { Row, RowOptions, RowToggle } from "~/components/ui/row";
import { Select } from "~/components/ui/select";
import { SettingsSection } from "~/components/ui/settings-section";
import { Spinner } from "~/components/ui/spinner";
import { useInspectorPreference } from "~/components/ui/inspector-preferences";
import type { SettingsDocumentState } from "./use-settings-document";

const THEMES = ["system", "dark", "light"] as const;
const VIEWS = ["day", "week", "month", "schedule"] as const;
const DETAILS_AS = ["panel", "floating"] as const;
const WEEK_STARTS = ["sunday", "monday"] as const;
const TIME_FORMATS = ["24h", "12h"] as const;
const DATE_FORMATS = ["dmy", "mdy", "ymd"] as const;

const choices = <Value extends string>(values: readonly Value[], label: (value: Value) => string) =>
  values.map((value) => ({ label: label(value), value }));

export type GeneralPanelProps = {
  document: SettingsDocumentState;
  /** Only for the push toggle here — a calendar's own rule lives on the calendar. */
  reminders?: ReminderControl;
};

/** Appearance, date and time, reminders and email: the synced preferences. */
export function GeneralPanel({ document, reminders }: GeneralPanelProps) {
  const t = useText(settingsArea);
  const tReminders = useText(remindersArea);
  const { error, loadFailed, retry, save, saving, settings } = document;
  const [inspectorPresentation, setInspectorPresentation] = useInspectorPreference();
  const [layoutError, setLayoutError] = useState("");
  const [pushBusy, setPushBusy] = useState(false);
  const [pushMessage, setPushMessage] = useState("");

  async function togglePush(wanted: boolean) {
    if (!reminders) return;
    setPushBusy(true);
    setPushMessage("");
    try {
      const enabled = await reminders.push.set(wanted);
      // A refused prompt is an answer, not an error. Saying where to change it
      // beats a toggle that springs back with no explanation.
      if (wanted && !enabled) setPushMessage(t("reminders.pushBlocked"));
    } catch {
      setPushMessage(t("reminders.pushFailed"));
    } finally {
      setPushBusy(false);
    }
  }

  if (loadFailed) {
    return (
      <div className="flex flex-col items-start gap-3">
        <InlineError className="w-full">{error}</InlineError>
        <Button variant="secondary" onClick={retry}>
          {t("common.retry")}
        </Button>
      </div>
    );
  }

  if (!settings) {
    return (
      <div aria-live="polite" className="flex items-center gap-3 text-13 text-muted-foreground" role="status">
        <Spinner />
        {t("document.loading")}
      </div>
    );
  }

  // The bottom of the reminder chain is always a concrete rule, so a settings
  // document that predates the field still gives the control something to show.
  const defaultReminder = settings.value.defaultReminder ?? DEFAULT_REMINDER_RULE;
  const notificationEmails = settings.value.notificationEmails ?? DEFAULT_NOTIFICATION_EMAILS;
  const saveDefaultReminder = (rule: ReminderRule) => save({ defaultReminder: rule });

  return (
    <>
      <span className="sr-only" role="status">
        {saving ? t("document.saving") : ""}
      </span>
      {error ? <InlineError>{error}</InlineError> : null}

      <SettingsSection title={t("appearance.title")} aria-busy={saving || undefined}>
        <RowOptions
          disabled={saving}
          label={t("appearance.theme")}
          options={choices(THEMES, (value) => t(`appearance.themes.${value}`))}
          value={settings.value.theme}
          onChange={(theme) => void save({ theme })}
        />
        <RowOptions
          disabled={saving}
          label={t("appearance.view")}
          options={choices(VIEWS, (value) => t(`appearance.views.${value}`))}
          value={settings.value.defaultCalendarView}
          onChange={(defaultCalendarView) => void save({ defaultCalendarView })}
        />
        <RowOptions
          label={t("appearance.details")}
          options={choices(DETAILS_AS, (value) => t(`appearance.detailsAs.${value}`))}
          value={inspectorPresentation}
          onChange={(value) => {
            try {
              setInspectorPresentation(value);
              setLayoutError("");
            } catch {
              setLayoutError(t("appearance.detailsNotSaved"));
            }
          }}
        />
      </SettingsSection>
      {layoutError ? <InlineError>{layoutError}</InlineError> : null}

      <SettingsSection title={t("dateTime.title")}>
        <RowOptions
          disabled={saving}
          label={t("dateTime.weekStart")}
          options={choices(WEEK_STARTS, (value) => t(`dateTime.weekStarts.${value}`))}
          value={settings.value.weekStartsOn}
          onChange={(weekStartsOn) => void save({ weekStartsOn })}
        />
        <RowOptions
          disabled={saving}
          label={t("dateTime.timeFormat")}
          options={choices(TIME_FORMATS, (value) => t(`dateTime.timeFormats.${value}`))}
          value={settings.value.timeFormat}
          onChange={(timeFormat) => void save({ timeFormat })}
        />
        <RowOptions
          disabled={saving}
          label={t("dateTime.dateFormat")}
          options={choices(DATE_FORMATS, (value) => t(`dateTime.dateFormats.${value}`))}
          value={settings.value.dateFormat}
          onChange={(dateFormat) => void save({ dateFormat })}
        />
      </SettingsSection>

      <SettingsSection
        title={t("reminders.title")}
        help={t("reminders.help")}
      >
        <Row
          label={t("reminders.timed")}
          layout="responsive-actions"
          trailing={
            <Select
              disabled={saving}
              label={t("reminders.timed")}
              options={reminderOptions(tReminders, defaultReminder, "timed")}
              size="compact"
              value={timedValue(defaultReminder)}
              onChange={(value) => void saveDefaultReminder(withTimed(defaultReminder, value))}
            />
          }
        />
        <Row
          label={t("reminders.allDay")}
          layout="responsive-actions"
          trailing={
            <Select
              disabled={saving}
              label={t("reminders.allDay")}
              options={reminderOptions(tReminders, defaultReminder, "allDay")}
              size="compact"
              value={allDayValue(defaultReminder)}
              onChange={(value) => void saveDefaultReminder(withAllDay(defaultReminder, value))}
            />
          }
        />
        {reminders?.push.available ? (
          <RowToggle
            checked={reminders.push.enabled}
            detail={pushMessage || undefined}
            disabled={saving || pushBusy}
            label={t("reminders.push")}
            onCheckedChange={(wanted) => void togglePush(wanted)}
          />
        ) : null}
      </SettingsSection>

      <SettingsSection title={t("email.title")} help={t("email.help")}>
        <RowToggle
          checked={notificationEmails.eventChanged}
          disabled={saving}
          label={t("email.eventChanged")}
          onCheckedChange={(eventChanged) =>
            void save({ notificationEmails: { ...notificationEmails, eventChanged } })
          }
        />
      </SettingsSection>
    </>
  );
}
