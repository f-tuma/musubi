import { Text, View } from "react-native";
import { colors, fonts } from "@/constants/theme";

/** An empty list: breathing room and one quiet line. */
export function Empty({ text }: { text: string }) {
  return (
    <View style={{ alignItems: "center", paddingVertical: 48 }}>
      <Text style={{ fontFamily: fonts.sans, fontSize: 14, color: colors.textSecondary }}>{text}</Text>
    </View>
  );
}
