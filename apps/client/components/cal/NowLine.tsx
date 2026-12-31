import { View } from "react-native";
import { colors } from "@/constants/theme";

/** Now: a red line with a dot at its start. The time itself is said by the label beside it. */
export function NowLine({ left, right, top, width }: { left: number; right?: number; top: number; width?: number }) {
  return (
    <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" pointerEvents="none" style={{ height: 2, left, position: "absolute", right, top: top - 1, width }}>
      <View style={{ backgroundColor: colors.nowLine, height: 2 }} />
      <View style={{ backgroundColor: colors.nowLine, borderRadius: 6, height: 12, left: -6, position: "absolute", top: -5, width: 12 }} />
    </View>
  );
}
