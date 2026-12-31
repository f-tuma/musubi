import { useMemo, useState } from "react";
import { ScrollView, Text, TextInput, View } from "react-native";
import { router } from "expo-router";
import { colors, fonts, styles } from "@/constants/theme";
import { calendarPigment } from "@musubi/design-system";
import { MUSUBI_CALENDAR_COLORS, PERSONAL_CALENDAR_COLOR } from "@musubi/types";
import { useApi } from "@/services/api";
import { useCalendarsStore } from "@/store/useCalendarsStore";
import { Btn } from "@/components/ui/Btn";
import { Tap } from "@/components/ui/Tap";
import { OnboardingScaffold } from "@/components/OnboardingScaffold";

// Onboarding step 2 — personalize the auto-created personal calendar.
export default function OnboardingCalendar() {
  const api = useApi();
  const { calendars, localUpdateCalendar } = useCalendarsStore();

  const personal = useMemo(() => calendars.find(c => c.isDefault), [calendars]);
  const [calName, setCalName] = useState<string | null>(null); // null = untouched
  const [color, setColor] = useState<string | null>(null);
  const shownName = calName ?? personal?.name ?? "Personal";
  const shownColor = color ?? personal?.color ?? PERSONAL_CALENDAR_COLOR;
  // A color from outside the palette shows as the nearest one; it changes only on a pick.
  const selectedColor = calendarPigment(shownColor).name;

  const continueNext = () => {
    if (personal && (calName !== null || color !== null)) {
      const updated = { ...personal, name: shownName.trim() || "Personal", color: shownColor };
      api.updateCalendar(updated).catch((e) => console.error("Calendar update failed:", e));
      localUpdateCalendar(updated);
    }
    router.push("/onboarding/sync");
  };

  return (
    <OnboardingScaffold
      step={2}
      title="Your calendar"
      subtitle="We made you a personal calendar. Make it yours."
      actions={
        <>
          <Btn label="Back" variant="secondary" style={{ flex: 1 }} onPress={() => router.back()} />
          <Btn label="Continue" style={{ flex: 2 }} onPress={continueNext} />
        </>
      }
    >
      <View style={styles.fieldContainer}>
        <Text style={styles.fieldLabel}>Name & color</Text>
        <TextInput
          value={shownName}
          onChangeText={setCalName}
          placeholder="Personal"
          placeholderTextColor={colors.textSecondary}
          autoCapitalize="words"
          accessibilityLabel="Personal calendar name"
          style={styles.fieldValueBig}
        />
        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginTop: 12 }}>
          <View style={{ flexDirection: "row", gap: 12 }}>
            {MUSUBI_CALENDAR_COLORS.map((c) => (
              <Tap
                key={c.hex}
                onPress={() => setColor(c.hex)}
                hitSlop={6}
                accessibilityLabel={`${c.name} calendar color`}
                accessibilityState={{ selected: selectedColor === c.name }}
                style={{
                  width: 32, height: 32, borderRadius: 16,
                  backgroundColor: c.hex,
                  borderWidth: selectedColor === c.name ? 2 : 0,
                  borderColor: colors.textPrimary,
                }}
              />
            ))}
          </View>
        </ScrollView>
        <Text style={{ fontFamily: fonts.sans, fontSize: 11, color: colors.textSecondary, marginTop: 10 }}>
          This calendar is yours alone and always stays with your account.
        </Text>
      </View>
    </OnboardingScaffold>
  );
}
