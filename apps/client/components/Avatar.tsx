import { Image, Text, View } from "react-native";
import { colors, fonts } from "@/constants/theme";

// User avatar: shows the profile image if present, otherwise a circle with the
// first letter of the name.
export function Avatar({ name, image, size = 36, background = colors.surfaceAvatar }: { name?: string; image?: string | null; size?: number; background?: string }) {
  const radius = size / 2;

  if (image) {
    return <Image source={{ uri: image }} style={{ width: size, height: size, borderRadius: radius }} />;
  }

  return (
    <View style={{
      width: size, height: size, borderRadius: radius,
      backgroundColor: background,
      alignItems: "center", justifyContent: "center",
    }}>
      <Text style={{ fontFamily: fonts.sans, fontSize: size * 0.4, color: colors.textSecondary }}>
        {(name ?? "?").charAt(0).toUpperCase()}
      </Text>
    </View>
  );
}
