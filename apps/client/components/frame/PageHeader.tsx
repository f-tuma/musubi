import type { ReactNode } from "react";
import { Text, View } from "react-native";
import { Feather } from "@expo/vector-icons";
import { router } from "expo-router";
import { controlHeights, layoutSpacing, spacing, typeSizes } from "@musubi/design-system";
import { frame } from "@musubi/i18n/areas/frame";
import { useText } from "@musubi/i18n/react";
import { Tap } from "@/components/ui/Tap";
import { colors, fonts } from "@/constants/theme";

/** Opened by a link there is nothing under a page, so it goes to the spaces. */
const leavePage = () => router.canGoBack() ? router.back() : router.replace("/(tabs)");

type Props = {
  title: string;
  onBack?: () => void;
  /** Stands at the right end. */
  actions?: ReactNode;
};

/** The top of a page that lies over the spaces, such as Settings. */
export function PageHeader({ title, onBack = leavePage, actions }: Props) {
  const t = useText(frame);
  return <View style={{
    alignItems: "center", backgroundColor: colors.surfaceCanvas, flexDirection: "row", gap: spacing[1],
    minHeight: layoutSpacing[14], paddingLeft: spacing[2], paddingRight: spacing[4],
  }}>
    <Tap accessibilityLabel={t("back")} onPress={onBack} style={{
      alignItems: "center", height: controlHeights.touch.compact, justifyContent: "center", width: controlHeights.touch.compact,
    }}>
      <Feather color={colors.textPrimary} name="arrow-left" size={24} />
    </Tap>
    <Text accessibilityRole="header" numberOfLines={2} style={{ color: colors.textPrimary, flex: 1, fontFamily: fonts.display, fontSize: typeSizes[28] }}>{title}</Text>
    {actions}
  </View>;
}
