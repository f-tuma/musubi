import { nativeRadii, typeSizes } from "@musubi/design-system";
import { Feather } from "@expo/vector-icons";
import { memo } from "react";
import { Pressable, Text, type StyleProp, type ViewStyle } from "react-native";
import { colors, fonts } from "@/constants/theme";
import { useCalendarText } from "./text";

/** Free time in a day. A tap adds an event in it. */
export const FreeSlot = memo(function FreeSlot({ label, onPress, style }: { label: string; onPress: () => void; style?: StyleProp<ViewStyle> }) {
  const { t } = useCalendarText();
  return (
    <Pressable
      accessibilityHint={t("free.add")}
      accessibilityLabel={label}
      accessibilityRole="button"
      onPress={onPress}
      style={({ pressed }) => [{
        alignItems: "center", backgroundColor: pressed ? colors.surfaceToday : colors.surfaceQuiet, borderRadius: nativeRadii.free,
        flexDirection: "row", gap: 8, minHeight: 44, paddingHorizontal: 18,
      }, style]}
      unstable_pressDelay={90}
    >
      <Text numberOfLines={1} style={{ color: colors.textSecondary, flex: 1, fontFamily: fonts.sans, fontSize: typeSizes[15] }}>{label}</Text>
      <Feather color={colors.textPrimary} name="plus" size={18} />
    </Pressable>
  );
});
