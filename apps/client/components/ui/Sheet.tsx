import { useRef, type ReactNode } from "react";
import { AccessibilityInfo, ScrollView, Text, View } from "react-native";
import { Feather } from "@expo/vector-icons";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { layoutSpacing, nativeRadii, spacing, typeSizes } from "@musubi/design-system";
import { frame } from "@musubi/i18n/areas/frame";
import { useText } from "@musubi/i18n/react";
import { BottomSheetFrame } from "@/components/ui/BottomSheetFrame";
import { ModalPortal } from "@/components/ui/ModalPortal";
import { Tap } from "@/components/ui/Tap";
import { colors, fonts } from "@/constants/theme";
import { useModalAnimation } from "@/hooks/useModalAnimation";

type Props = {
  visible: boolean;
  onClose: () => void;
  title: string;
  /** Stands in place of the visible title, beside the close button. */
  header?: ReactNode;
  /** Stays at the bottom under the scrolled content: the main button. */
  footer?: ReactNode;
  children: ReactNode;
};

/**
 * A sheet from the bottom. The scrim, a drag down, the close button and Android
 * Back close it; the keyboard lifts it; a screen reader starts at its top.
 */
export function Sheet({ visible, ...sheet }: Props) {
  return visible ? <OpenSheet {...sheet} /> : null;
}

function OpenSheet({ onClose, title, header, footer, children }: Omit<Props, "visible">) {
  const t = useText(frame);
  const motion = useModalAnimation(true, onClose);
  const insets = useSafeAreaInsets();
  const start = useRef<View>(null);
  const focused = useRef(false);
  // The host shows the sheet after this component mounts, so its layout is the
  // first moment there is something to move the focus to.
  const focusStart = () => {
    if (focused.current || !start.current) return;
    focused.current = true;
    AccessibilityInfo.sendAccessibilityEvent(start.current, "focus");
  };
  const bottom = Math.max(insets.bottom, spacing[4]);

  return <ModalPortal onRequestClose={motion.handleClose} visible>
    <BottomSheetFrame motion={motion} onClose={motion.handleClose} header={
      <View style={{ alignItems: "center", flexDirection: "row", gap: spacing[3], paddingBottom: spacing[3], paddingHorizontal: spacing[5] }}>
        <View accessibilityLabel={header ? title : undefined} accessible={!header} onLayout={header ? undefined : focusStart} ref={header ? undefined : start} style={{ flex: 1 }}>
          {header ?? <Text accessibilityRole="header" style={{ color: colors.textPrimary, fontFamily: fonts.display, fontSize: typeSizes[24] }}>{title}</Text>}
        </View>
        <View onLayout={header ? focusStart : undefined}>
          <Tap accessibilityLabel={t("close")} onPress={motion.handleClose} ref={header ? start : undefined} style={{
            alignItems: "center", backgroundColor: colors.surfaceQuiet, borderRadius: nativeRadii.pill,
            height: layoutSpacing[12], justifyContent: "center", width: layoutSpacing[12],
          }}>
            <Feather color={colors.textPrimary} name="x" size={22} />
          </Tap>
        </View>
      </View>
    }>
      <ScrollView contentContainerStyle={{ paddingBottom: footer ? spacing[4] : bottom, paddingHorizontal: spacing[5] }}
        keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false} style={{ flexShrink: 1 }}>
        {children}
      </ScrollView>
      {footer ? <View style={{ paddingBottom: bottom, paddingHorizontal: spacing[5], paddingTop: spacing[2] }}>{footer}</View> : null}
    </BottomSheetFrame>
  </ModalPortal>;
}
