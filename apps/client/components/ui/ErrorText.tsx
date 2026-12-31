import { Feather } from "@expo/vector-icons";
import { Text, type TextProps } from "react-native";
import { colors, styles } from "@/constants/theme";

/**
 * What is wrong, beside the thing that is wrong. An icon and plain text: red
 * belongs to now and today.
 */
export function ErrorText({ children, style, ...props }: TextProps) {
  return (
    <Text accessibilityRole="alert" {...props} style={[styles.errorText, style]}>
      <Feather name="alert-circle" size={12} color={colors.textPrimary} /> {children}
    </Text>
  );
}
