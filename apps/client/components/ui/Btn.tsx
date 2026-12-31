import { ReactNode } from "react";
import { ActivityIndicator, Text, ViewStyle } from "react-native";
import { colors, styles } from "@/constants/theme";
import { Tap } from "./Tap";

type Props = {
  label: string;
  onPress: () => void;
  variant?: "primary" | "secondary" | "destructive";
  icon?: ReactNode;
  disabled?: boolean;
  /** Shows a spinner and blocks presses — wire to your in-flight state. */
  loading?: boolean;
  style?: ViewStyle;
};

// The app button: theme variant + press feel + haptic + busy state in one place.
export function Btn({ label, onPress, variant = "primary", icon, disabled, loading, style }: Props) {
  // Resolved at render, not module scope — styles/colors mutate on theme switch.
  const v = {
    primary: { box: styles.btnPrimary, label: colors.controlOnFill },
    secondary: { box: styles.btnSecondary, label: colors.textPrimary },
    destructive: { box: styles.btnRemove, label: colors.accentOnPrimary },
  }[variant];
  const blocked = disabled || loading;
  const labelColor = blocked ? colors.textSecondary : v.label;
  return (
    <Tap
      onPress={onPress}
      disabled={blocked}
      haptic={variant === "destructive" ? "warn" : "tap"}
      style={[blocked ? styles.btnDisabled : v.box, style]}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: !!blocked, busy: !!loading }}
    >
      {loading ? <ActivityIndicator size="small" color={labelColor} /> : icon}
      <Text style={[styles.btnText, { color: labelColor }]}>{label}</Text>
    </Tap>
  );
}
