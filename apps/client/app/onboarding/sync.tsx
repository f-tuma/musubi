import { useCallback, useMemo, useState } from "react";
import { Text, View } from "react-native";
import { router, useFocusEffect } from "expo-router";
import { colors, fonts, styles } from "@/constants/theme";
import { providerFlavor } from "@musubi/types";
import { useCalendarsStore } from "@/store/useCalendarsStore";
import { useRefreshData } from "@/hooks/useRefreshData";
import { Btn } from "@/components/ui/Btn";
import { OnboardingScaffold } from "@/components/OnboardingScaffold";
import SyncCalendarModal from "@/components/calendar/SyncCalendarModal";
import { Feather, Ionicons } from "@expo/vector-icons";

// Onboarding step 3 — connect external calendars. Sharing comes next; the
// final step flips settings.onboarded on the server.
export default function OnboardingSync() {
  const refresh = useRefreshData();
  const { calendars } = useCalendarsStore();

  const [syncVisible, setSyncVisible] = useState(false);

  // Refresh whenever this step gains focus — the OAuth round-trip lands back
  // here and the freshly synced calendars should show up in the list.
  useFocusEffect(useCallback(() => { refresh().catch(() => { }); }, []));

  // One row per connected account, with the provider's icon + account label.
  const accounts = useMemo(() => {
    const map = new Map<string, { flavor: string | null; label: string }>();
    for (const c of calendars) {
      if (!c.provider || !c.accountId) continue;
      const key = `${c.provider}:${c.accountId}`;
      if (!map.has(key)) {
        map.set(key, { flavor: providerFlavor(c), label: c.accountLabel || c.provider });
      }
    }
    return [...map.values()];
  }, [calendars]);

  const ProviderIcon = ({ flavor }: { flavor: string | null }) => {
    if (flavor === "google") return <Ionicons name="logo-google" size={16} color={colors.textSecondary} />;
    if (flavor === "microsoft") return <Ionicons name="logo-microsoft" size={16} color={colors.textSecondary} />;
    if (flavor === "apple") return <Ionicons name="logo-apple" size={17} color={colors.textSecondary} />;
    return <Ionicons name="cloud" size={16} color={colors.textSecondary} />;
  };

  return (
    <OnboardingScaffold
      step={3}
      title="Bring your schedule"
      subtitle="See your existing events alongside Musubi's."
      actions={
        <>
          <Btn label="Back" variant="secondary" style={{ flex: 1 }} onPress={() => router.back()} />
          <Btn label="Continue" style={{ flex: 2 }} onPress={() => router.push("/onboarding/share")} />
        </>
      }
    >
      <View style={styles.fieldContainer}>
        <Btn
          label={accounts.length > 0 ? "Connect another calendar" : "Connect a calendar"}
          variant="secondary"
          icon={<Feather name="refresh-cw" size={14} color={colors.textSecondary} />}
          onPress={() => setSyncVisible(true)}
        />
        <Text style={{ fontFamily: fonts.sans, fontSize: 13, color: colors.textSecondary, marginTop: 12, textAlign: "center" }}>
          {accounts.length > 0
            ? "Connected — events will appear after the first sync."
            : "Connect Google, Outlook, or Apple/iCloud. You can also do this anytime later from the Calendars tab."}
        </Text>
      </View>
      {accounts.length > 0 && (
        <View style={[styles.fieldContainer, { gap: 10 }]}>
          {accounts.map((a) => (
            <View key={a.label} style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
              <ProviderIcon flavor={a.flavor} />
              <Text style={{ fontFamily: fonts.sans, fontSize: 14, color: colors.textPrimary, flex: 1 }} numberOfLines={1}>
                {a.label}
              </Text>
              <Feather name="check" size={16} color={colors.textSecondary} />
            </View>
          ))}
        </View>
      )}

      <SyncCalendarModal
        visible={syncVisible}
        onClose={() => setSyncVisible(false)}
        onConnected={() => {
          // Connection flows already completed their scoped provider import.
          refresh({ full: true, providerSync: false }).catch(() => { });
        }}
        callbackURL="/onboarding/sync"
      />
    </OnboardingScaffold>
  );
}
