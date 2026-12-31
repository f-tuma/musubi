import type { ReactNode } from "react";
import { Text, View } from "react-native";
import { Feather } from "@expo/vector-icons";
import { router } from "expo-router";
import { controlHeights, layoutSpacing, spacing, typeSizes } from "@musubi/design-system";
import { frame } from "@musubi/i18n/areas/frame";
import { useText } from "@musubi/i18n/react";
import { Avatar } from "@/components/Avatar";
import { Tap } from "@/components/ui/Tap";
import { colors, fonts } from "@/constants/theme";
import { useServer } from "@/contexts/ServerContext";

const TITLE_LINE = 34;

type Props = {
  title: string;
  /** Opens the sheet of this space. Without it the title is only a heading. */
  onTitlePress?: () => void;
  titleHint?: string;
  /** Stands between the title and the account circle. */
  actions?: ReactNode;
  /** The row under the title. */
  children?: ReactNode;
};

/** The top of every space: where I am, and my account on the right. */
export function SpaceHeader({ title, onTitlePress, titleHint, actions, children }: Props) {
  const t = useText(frame);
  const user = useServer().authClient.useSession().data?.user;
  const heading = <Text accessibilityRole={onTitlePress ? undefined : "header"} numberOfLines={2}
    style={{ color: colors.textPrimary, flexShrink: 1, fontFamily: fonts.display, fontSize: typeSizes[28], lineHeight: TITLE_LINE }}>{title}</Text>;

  return <View style={{ backgroundColor: colors.surfaceCanvas }}>
    <View style={{ alignItems: "center", flexDirection: "row", gap: spacing[2], minHeight: layoutSpacing[14], paddingLeft: spacing[5], paddingRight: spacing[4] }}>
      <View style={{ flex: 1 }}>
        {onTitlePress ? <Tap accessibilityHint={titleHint} accessibilityLabel={title} onPress={onTitlePress} style={{
          alignItems: "center", alignSelf: "flex-start", flexDirection: "row", gap: spacing[1], minHeight: controlHeights.touch.compact,
        }}>
          {heading}
          <Feather color={colors.textPrimary} name="chevron-down" size={22} />
        </Tap> : heading}
      </View>
      {actions}
      <Tap accessibilityLabel={t("account")} onPress={() => router.navigate("/settings")} style={{
        alignItems: "center", height: controlHeights.touch.compact, justifyContent: "center", width: controlHeights.touch.compact,
      }}>
        <Avatar background={colors.surfacePanel} image={user?.image} name={user?.name} size={layoutSpacing[10]} />
      </Tap>
    </View>
    {children}
  </View>;
}
