import EventDeliveryModal from "@/components/calendar/EventDeliveryModal";
import {
  SettingRowAction,
  SettingRowOptions,
  SettingRowToggle,
} from "@/components/SettingRow";
import { reminders as remindersArea } from "@musubi/i18n/areas/reminders";
import { settings } from "@musubi/i18n/areas/settings";
import { settingsPhone } from "@musubi/i18n/areas/settings-phone";
import { useText } from "@musubi/i18n/react";
import { reminderLabel, reminderOptions } from "@musubi/i18n/reminders";
import InputModal from "@/components/TextInputModal";
import { colors, fonts, styles } from "@/constants/theme";
import {
  allDayValue,
  CalendarView,
  DEFAULT_NOTIFICATION_EMAILS,
  DEFAULT_REMINDER_RULE,
  NotificationEmails,
  ReminderRule,
  SettingsPatch,
  isSilentRule,
  timedValue,
  withAllDay,
  withTimed,
} from "@musubi/types";
import { useServer } from "@/contexts/ServerContext";
import { useApi } from "@/services/api";
import { useSettingsStore } from "@/store/useSettingsStore";
import { useEffect, useRef, useState } from "react";
import {
  View,
  Text,
  ScrollView,
  RefreshControl,
  Share,
  StyleSheet,
  Linking,
  Platform,
} from "react-native";
import { useRefreshData } from "@/hooks/useRefreshData";
import { Btn } from "@/components/ui/Btn";
import { Tap } from "@/components/ui/Tap";
import { success, warn } from "@/lib/haptics";
import { Avatar } from "@/components/Avatar";
import { pickAvatarBase64 } from "@/lib/avatar";
import { Feather } from "@expo/vector-icons";
import { requestSignOut } from "@/lib/signOut";
import { showToast } from "@/components/ui/Toast";
import { fetchWithTimeout, userFacingError } from "@/lib/network";
import Constants from "expo-constants";
import { queueSettingsPatch } from "@/services/settingsSync";
import { getServerDiagnostics } from "@/lib/serverDiagnostics";
import { requestEventNotificationPermission } from "@/services/notifications";
import { buildReport, collectDebugSnapshot } from "@/services/debugReport";
import {
  developerModeEnabled,
  setDeveloperMode,
} from "@/services/developerMode";
import { registerTap, type TapState } from "@/lib/developerMode";
import { formatChecks, summarise } from "@/lib/healthChecks";
import { router } from "expo-router";
import { useCalendarsStore } from "@/store/useCalendarsStore";
import { OptionPicker, type PickerOption } from "@/components/ui/OptionPicker";

const SUPPORT_EMAIL = "hello@f-tuma.dev";
const FEEDBACK_URL = "https://feedback.musubi.pro/";
const KOFI_URL = "https://ko-fi.com/frgtn";
const PRIVACY_URL = "https://musubi.pro/privacy/";
const TERMS_URL = "https://musubi.pro/terms/";

export default function SettingsTab() {
  const t = useText(settings);
  const tPhone = useText(settingsPhone);
  const tReminders = useText(remindersArea);
  const [deliveryVisible, setDeliveryVisible] = useState(false);
  const api = useApi();
  const { authClient, apiUrl } = useServer();
  const calendars = useCalendarsStore((state) => state.calendars);
  const settingsDocument = useSettingsStore((state) => state.settingsDocument);
  const [picker, setPicker] = useState<{
    apply: (value: string) => void;
    choices: PickerOption[];
    title: string;
    value: string;
  } | null>(null);
  const {
    defaultCalendarView,
    setDefaultCalendarView,
    weekStartsOn,
    setWeekStartsOn,
    timeFormat,
    setTimeFormat,
    dateFormat,
    setDateFormat,
    theme,
    setTheme,
    tabBarLabels,
    setTabBarLabels,
  } = useSettingsStore();

  const [confrimDeleteVisible, setConfirmDeleteVisible] = useState(false);
  // In-app deletion is email-confirmed, so it needs the server to send email.
  // Assume it can until told otherwise (old servers omit the flag).
  const [emailEnabled, setEmailEnabled] = useState(true);
  const [emailModalVisible, setEmailModalVisible] = useState(false);
  useEffect(() => {
    if (!apiUrl) return;
    fetchWithTimeout(`${apiUrl}/api/v1/server`)
      .then((r) => r.json())
      .then(({ email }) => setEmailEnabled(email !== false))
      .catch(() => {});
  }, [apiUrl]);
  const [nameModalVisible, setNameModalVisible] = useState(false);
  const [avatarBusy, setAvatarBusy] = useState(false);
  const userSession = authClient.useSession();
  const appVersion =
    Constants.nativeAppVersion ?? Constants.expoConfig?.version ?? "unknown";
  const appBuild =
    Constants.nativeBuildVersion ??
    String(
      Platform.OS === "android"
        ? (Constants.expoConfig?.android?.versionCode ?? "dev")
        : "dev",
    );

  const openExternal = async (url: string, fallback: string) => {
    try {
      await Linking.openURL(url);
    } catch (error) {
      warn();
      console.warn("Could not open external link:", error);
      showToast({ message: fallback });
    }
  };

  /**
   * Hand the whole report to the share sheet.
   *
   * It used to be a `mailto:` with the diagnostics in the body, and a body is
   * part of a URL — clients truncate long ones without saying so, which is the
   * worst possible failure for a bug report: it arrives, it looks complete, and
   * the half that named the problem is gone.
   *
   * The share sheet has no length limit, shows the person exactly what they are
   * sending before it leaves the device, and lets them pick where it goes. Mail
   * is still one of those choices, with our address offered below it.
   *
   * The check verdicts lead, because they are the part that says which of the
   * silent failures this is.
   */
  const openProblemReport = async () => {
    const snapshot = await collectDebugSnapshot({
      apiUrl,
      getSession: () => authClient.getSession(),
    }).catch(() => null);

    // i18n-english: we read the report.
    const report = [
      "What happened, and what did you expect instead?",
      "",
      "",
      "---",
      ...(snapshot
        ? [
            `Checks: ${summarise(snapshot.checks)}`,
            "",
            formatChecks(snapshot.checks),
            "",
            buildReport(snapshot),
          ]
        : [
            // A report that cannot be filed because the checks failed is worse
            // than one without them.
            "Checks: could not be run.",
            `Musubi ${appVersion} (${appBuild})`,
            `${Platform.OS} ${String(Platform.Version)}`,
            `Server: ${apiUrl ?? "unknown"}`,
            "Requests:",
            getServerDiagnostics(),
          ]),
      "",
      `Calendars: ${calendars.length}`,
      ...calendars.map(
        (calendar) =>
          `- ${calendar.name}: ${calendar.serverUrl ?? "home"} (${calendar.provider ?? "musubi"})`,
      ),
      "",
      `Send to ${SUPPORT_EMAIL}`,
    ].join("\n");

    try {
      await Share.share({ message: report, title: "Musubi problem report" }); // i18n-english: we read it.
    } catch {
      warn();
      showToast({
        message: tPhone("help.reportFailed", { email: SUPPORT_EMAIL }),
      });
    }
  };

  const changeAvatar = async () => {
    setAvatarBusy(true);
    try {
      const base64 = await pickAvatarBase64();
      if (!base64) return; // cancelled
      const url = await api.uploadAvatar(base64);
      await authClient.updateUser({ image: url });
      success();
    } catch (e) {
      warn();
      console.error("Avatar upload failed:", e);
      showToast({
        message: userFacingError(e, t("profile.photo.failed")),
      });
    } finally {
      setAvatarBusy(false);
    }
  };

  const changeName = async (value: string) => {
    const trimmed = value.trim();
    if (!trimmed || trimmed === userSession.data?.user.name) return;
    try {
      await authClient.updateUser({ name: trimmed });
      success();
    } catch (e) {
      warn();
      console.error("Name update failed:", e);
      showToast({ message: userFacingError(e, t("editName.failed")) });
    }
  };

  const changeEmail = async (value: string) => {
    const next = value.trim().toLowerCase();
    const current = userSession.data?.user.email;
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(next)) {
      showToast({ message: tPhone("account.notAnEmail") });
      return;
    }
    if (!current || next === current.toLowerCase()) return;
    try {
      const { error } = await authClient.changeEmail({ newEmail: next });
      if (error) throw new Error(error.message);
      success();
      // Which inbox to check is the whole answer. A verified address approves
      // the move itself, so a stolen session cannot take the account somewhere
      // its owner can no longer reach; an unverified one proves the new address
      // instead. The wording never says whether the new address already exists —
      // the server answers the same either way, on purpose.
      showToast({
        message: userSession.data?.user.emailVerified
          ? t("editEmail.checkCurrent", { email: current })
          : t("editEmail.checkNew", { email: next }),
      });
    } catch (e) {
      warn();
      console.error("Email change failed:", e);
      showToast({
        message: userFacingError(e, t("editEmail.failed")),
      });
    }
  };

  const refresh = useRefreshData();
  const [refreshing, setRefreshing] = useState(false);
  const onRefresh = async function runRefresh() {
    setRefreshing(true);
    try {
      await refresh();
    } catch (e) {
      console.error(e);
      showToast({
        message: userFacingError(e, tPhone("refreshFailed")),
        actionLabel: t("common.retry"),
        onAction: () =>
          setTimeout(() => {
            void runRefresh();
          }, 320),
      });
    } finally {
      setRefreshing(false);
    }
  };

  // Autosave: settings persist the moment they change — no Save button to forget.
  // `patch` carries the just-changed value (store reads here would be stale).
  // The bottom of the reminder chain is always a concrete rule, so an account
  // whose settings predate the field still gives the pills something to show.
  const defaultReminder =
    settingsDocument?.value.defaultReminder ?? DEFAULT_REMINDER_RULE;

  const notificationEmails =
    settingsDocument?.value.notificationEmails ?? DEFAULT_NOTIFICATION_EMAILS;

  const saveNotificationEmails = (patch: Partial<NotificationEmails>) => {
    save({ notificationEmails: { ...notificationEmails, ...patch } });
  };

  /**
   * Open the picker for one reminder row.
   *
   * A row of pills only holds three choices before it squashes, and reminders
   * have more — plus one extra whenever a rule set on another device has no
   * button here. So `SettingRowAction` shows what is set and this opens the
   * list, in the app's own dressing rather than a platform sheet.
   */
  const pickReminder = (
    title: string,
    choices: PickerOption[],
    value: string,
    apply: (next: string) => void,
  ) => {
    setPicker({ apply, choices, title, value });
  };

  /**
   * Save the rule, and make sure the OS will actually let it ring.
   *
   * Permission used to be asked for in exactly one place — saving an event with
   * a reminder in the event form. Someone who set their reminders here and
   * never opened that form was never asked, so every reminder this rule
   * produced was scheduled, recorded, and then dropped by the OS in silence.
   *
   * Setting a rule is the honest moment to ask: it is the user saying they want
   * to be reminded. A silent rule asks for nothing, because it will never ring.
   */
  const saveDefaultReminder = (rule: ReminderRule) => {
    save({ defaultReminder: rule });
    if (isSilentRule(rule)) return;
    void requestEventNotificationPermission().then((granted) => {
      if (granted) return;
      showToast({
        message: tPhone("remindersBlocked"),
      });
    });
  };

  /**
   * Ten taps on the version row show the diagnostics row; ten more hide it.
   *
   * A toggle rather than a shortcut straight into the screen, because the
   * screen is somewhere you go back to — once a report is being gathered, the
   * gesture stops being a way in and starts being an obstacle. Hidden by
   * default all the same: a "Diagnostics" row in a calendar app is a row every
   * user has to read past forever, for a screen almost none of them want.
   *
   * Read synchronously from the local blob so the row is already in its right
   * state on the first frame.
   */
  const [developer, setDeveloper] = useState(developerModeEnabled);
  const taps = useRef<TapState>({ count: 0, lastAt: 0 });

  const tapVersion = () => {
    const next = registerTap(taps.current, Date.now(), developer);
    taps.current = { count: next.count, lastAt: next.lastAt };
    if (next.toggled === null) return;

    success();
    setDeveloper(next.toggled);
    void setDeveloperMode(next.toggled).catch((e) => {
      console.warn("Developer mode could not be saved:", e);
    });
    showToast({
      message: next.toggled
        ? tPhone("developerOn")
        : tPhone("developerOff"),
    });
  };

  const save = (patch: SettingsPatch) => {
    queueSettingsPatch(api, patch).catch((e) => {
      warn();
      console.error("Settings save failed:", e);
      showToast({
        message: userFacingError(e, tPhone("saveFailed")),
      });
    });
  };

  const handleSignOut = () => requestSignOut(authClient);

  const handleUserDelete = async () => {
    // Deletion is confirmed by email: this authenticated request only triggers
    // the confirmation link. The account is removed when the user opens it, so
    // we keep them signed in until then rather than claiming it's already gone.
    try {
      await api.deleteUser();
    } catch (error) {
      warn();
      throw new Error(
        userFacingError(error, tPhone("account.deleteFailed")),
      );
    }

    success();
    showToast({
      message: t("deleteAccount.sent"),
    });
  };

  const testDeleteConfirm = async (v: string) => {
    if (v === userSession.data?.user.name!) {
      return { ok: true, error: "" };
    }
    return { ok: false, error: tPhone("account.nameMismatch") };
  };

  return (
    <View style={styles.screen}>
      <View style={styles.header}>
        <Text style={styles.screenTitle}>{t("window.title")}</Text>
      </View>
      <ScrollView
        showsVerticalScrollIndicator={false}
        refreshControl={
          <RefreshControl refreshing={refreshing} onRefresh={onRefresh} />
        }
      >
        {/* Who you are — tap the avatar to change the photo, tap the name to rename. */}
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 14,
            padding: 20,
            borderBottomWidth: 1,
            borderColor: colors.borderSubtle,
          }}
        >
          <Tap
            onPress={changeAvatar}
            disabled={avatarBusy}
            scaleTo={0.95}
            accessibilityLabel={t("profile.photo.choose")}
          >
            <View style={{ opacity: avatarBusy ? 0.5 : 1 }}>
              <Avatar
                name={userSession.data?.user.name ?? "?"}
                image={userSession.data?.user.image}
                size={52}
              />
              <View
                style={{
                  position: "absolute",
                  right: -3,
                  bottom: -3,
                  width: 20,
                  height: 20,
                  borderRadius: 10,
                  backgroundColor: colors.controlFill,
                  alignItems: "center",
                  justifyContent: "center",
                  borderWidth: 2,
                  borderColor: colors.surfacePanel,
                }}
              >
                <Feather name="camera" size={10} color={colors.controlOnFill} />
              </View>
            </View>
          </Tap>
          <Tap
            onPress={() => setNameModalVisible(true)}
            scaleTo={1}
            style={{ flex: 1, gap: 2 }}
            accessibilityLabel={tPhone("account.changeName", {
              name: userSession.data?.user.name ?? tPhone("account.unknownName"),
            })}
          >
            <View
              style={{ flexDirection: "row", alignItems: "center", gap: 6 }}
            >
              <Text
                style={{
                  fontFamily: fonts.display,
                  fontSize: 20,
                  color: colors.textPrimary,
                }}
              >
                {userSession.data?.user.name}
              </Text>
              <Feather name="edit-2" size={12} color={colors.textSecondary} />
            </View>
            <Text
              style={{
                fontFamily: fonts.sans,
                fontSize: 12,
                color: colors.textSecondary,
              }}
            >
              {userSession.data?.user.email}
            </Text>
            <Text
              style={{
                fontFamily: fonts.sans,
                fontSize: 11,
                color: colors.textSecondary,
              }}
            >
              {apiUrl?.slice(8)}
            </Text>
          </Tap>
        </View>

        <Text style={[styles.sectionLabel, local.sectionHeading]}>
          {t("appearance.title")}
        </Text>
        <SettingRowOptions
          label={t("appearance.theme")}
          value={theme}
          options={["system", "dark", "light"]}
          labels={{
            system: t("appearance.themes.system"),
            dark: t("appearance.themes.dark"),
            light: t("appearance.themes.light"),
          }}
          onChange={(v) => {
            setTheme(v as "system" | "dark" | "light");
            save({ theme: v as "system" | "dark" | "light" });
          }}
        />
        <SettingRowToggle
          label={tPhone("tabLabels")}
          toggle={tabBarLabels}
          onToggle={() => {
            setTabBarLabels(!tabBarLabels);
            save({ tabBarLabels: !tabBarLabels });
          }}
        />
        <SettingRowOptions
          label={tPhone("defaultView")}
          value={defaultCalendarView}
          options={["day", "week", "month", "schedule"]}
          labels={{
            day: t("appearance.views.day"),
            week: t("appearance.views.week"),
            month: t("appearance.views.month"),
            schedule: t("appearance.views.schedule"),
          }}
          onChange={(v) => {
            const next = v as CalendarView;
            setDefaultCalendarView(next);
            save({ defaultCalendarView: next });
          }}
        />
        <SettingRowOptions
          label={tPhone("weekStartsOn")}
          value={weekStartsOn}
          options={["sunday", "monday"]}
          labels={{
            sunday: t("dateTime.weekStarts.sunday"),
            monday: t("dateTime.weekStarts.monday"),
          }}
          onChange={(v) => {
            setWeekStartsOn(v as "monday" | "sunday");
            save({ weekStartsOn: v as "monday" | "sunday" });
          }}
        />
        <SettingRowOptions
          label={tPhone("timeFormat")}
          value={timeFormat}
          options={["24h", "12h"]}
          labels={{
            "24h": tPhone("timeFormats.24h"),
            "12h": tPhone("timeFormats.12h"),
          }}
          onChange={(v) => {
            setTimeFormat(v as "12h" | "24h");
            save({ timeFormat: v as "12h" | "24h" });
          }}
        />
        <SettingRowOptions
          label={tPhone("dateFormat")}
          value={dateFormat}
          options={["dmy", "mdy", "ymd"]}
          labels={{
            dmy: t("dateTime.dateFormats.dmy"),
            mdy: t("dateTime.dateFormats.mdy"),
            ymd: t("dateTime.dateFormats.ymd"),
          }}
          onChange={(v) => {
            setDateFormat(v as "dmy" | "mdy" | "ymd");
            save({ dateFormat: v as "dmy" | "mdy" | "ymd" });
          }}
        />

        <Text style={[styles.sectionLabel, local.sectionHeading]}>
          {t("reminders.title")}
        </Text>
        <SettingRowAction
          label={tPhone("timedEvents")}
          detail={tPhone("timedEventsDetail")}
          value={reminderLabel(tReminders, defaultReminder, "timed")}
          onPress={() =>
            pickReminder(
              t("reminders.timed"),
              reminderOptions(tReminders, defaultReminder, "timed"),
              timedValue(defaultReminder),
              (value) => saveDefaultReminder(withTimed(defaultReminder, value)),
            )
          }
        />
        <SettingRowAction
          label={tPhone("allDayEvents")}
          detail={tPhone("allDayEventsDetail")}
          value={reminderLabel(tReminders, defaultReminder, "allDay")}
          onPress={() =>
            pickReminder(
              t("reminders.allDay"),
              reminderOptions(tReminders, defaultReminder, "allDay"),
              allDayValue(defaultReminder),
              (value) =>
                saveDefaultReminder(withAllDay(defaultReminder, value)),
            )
          }
        />

        <Text style={[styles.sectionLabel, local.sectionHeading]}>
          {tPhone("emailMeWhen")}
        </Text>
        <SettingRowToggle
          label={tPhone("eventChanged")}
          toggle={notificationEmails.eventChanged}
          onToggle={() =>
            saveNotificationEmails({
              eventChanged: !notificationEmails.eventChanged,
            })
          }
        />

        <Text style={[styles.sectionLabel, local.sectionHeading]}>
          {tPhone("help.title")}
        </Text>
        <SettingRowAction
          label={tPhone("help.feedback")}
          detail={tPhone("help.feedbackDetail")}
          external
          onPress={() =>
            void openExternal(
              FEEDBACK_URL,
              tPhone("help.feedbackAt"),
            )
          }
        />
        <SettingRowAction
          label={tPhone("help.report")}
          detail={tPhone("help.reportDetail")}
          onPress={() => void openProblemReport()}
        />
        <SettingRowAction
          label={tPhone("help.support")}
          detail={tPhone("help.supportDetail")}
          external
          onPress={() =>
            void openExternal(KOFI_URL, tPhone("help.supportAt"))
          }
        />
        <SettingRowAction
          label={t("about.privacy")}
          external
          onPress={() =>
            void openExternal(
              PRIVACY_URL,
              tPhone("help.privacyAt"),
            )
          }
        />
        <SettingRowAction
          label={t("about.terms")}
          external
          onPress={() =>
            void openExternal(
              TERMS_URL,
              tPhone("help.termsAt"),
            )
          }
        />
        <SettingRowAction
          label={t("about.version")}
          value={`${appVersion} (${appBuild})`}
          onPress={tapVersion}
          secret
        />
        {developer ? (
          <SettingRowAction
            label={tPhone("diagnostics")}
            detail={tPhone("diagnosticsDetail")}
            onPress={() => router.push("/debug")}
          />
        ) : null}

        <Text style={[styles.sectionLabel, local.sectionHeading]}>{tPhone("sync")}</Text>
        <SettingRowAction label={tPhone("delivery")} detail={tPhone("deliveryDetail")} onPress={() => setDeliveryVisible(true)} />

        <Text style={[styles.sectionLabel, local.sectionHeading]}>{t("section.account")}</Text>
        <View style={{ paddingHorizontal: 16, paddingBottom: 32, gap: 10 }}>
          <Btn
            label={tPhone("account.changeEmail")}
            variant="secondary"
            onPress={() =>
              emailEnabled
                ? setEmailModalVisible(true)
                : showToast({
                    message: tPhone("account.emailNeedsServer"),
                  })
            }
          />
          <Btn label={tPhone("account.signOut")} variant="secondary" onPress={handleSignOut} />
          <Btn
            label={tPhone("account.delete")}
            variant="destructive"
            onPress={() =>
              emailEnabled
                ? setConfirmDeleteVisible(true)
                : showToast({
                    message: tPhone("account.deleteNeedsServer"),
                  })
            }
          />
        </View>
      </ScrollView>
      <EventDeliveryModal visible={deliveryVisible} onClose={() => setDeliveryVisible(false)} />
      <InputModal
        visible={emailModalVisible}
        title={tPhone("account.newEmail")}
        placeholder={userSession.data?.user.email ?? "you@example.com"}
        onClose={() => setEmailModalVisible(false)}
        onConfirm={changeEmail}
      />
      <InputModal
        visible={nameModalVisible}
        title={t("profile.name")}
        placeholder={userSession.data?.user.name ?? tPhone("account.yourName")}
        onClose={() => setNameModalVisible(false)}
        onConfirm={changeName}
      />
      <InputModal
        visible={confrimDeleteVisible}
        isDelete
        title={tPhone("account.deleteConfirm")}
        placeholder={userSession.data?.user.name!}
        onClose={() => setConfirmDeleteVisible(false)}
        onTest={(value) => testDeleteConfirm(value)}
        onConfirm={handleUserDelete}
      />
      <OptionPicker
        visible={picker !== null}
        title={picker?.title ?? ""}
        options={picker?.choices ?? []}
        value={picker?.value}
        onSelect={(value) => picker?.apply(value)}
        onClose={() => setPicker(null)}
      />
    </View>
  );
}

const local = StyleSheet.create({
  sectionHeading: {
    paddingHorizontal: 16,
    paddingTop: 24,
    paddingBottom: 8,
  },
});
