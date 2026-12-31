import { Text } from "react-native";
import { colors, fonts } from "@/constants/theme";
import type { UnsavedField } from "@/store/useEventDetailStore";

/** These have a control of their own in the editors, which shows the value. */
const IN_THE_FORM: readonly string[] = ["title", "description", "location", "url", "time", "reminder"];

/** Under the title of an editor that opened with a refused change: which of its values are not saved. */
export function UnsavedNote({ fields }: { fields: readonly UnsavedField[] }) {
  const named = fields.map(({ label, mine, name }) => IN_THE_FORM.includes(name) ? label : `${label}: ${mine}`);
  return <Text accessibilityRole="alert" style={{ color: colors.accentPrimary, fontFamily: fonts.sans, fontSize: 12, paddingHorizontal: 22, paddingTop: 10 }}>
    {`Not saved yet: ${named.join(", ")}`}
  </Text>;
}
