import { useSafeAreaInsets } from "react-native-safe-area-context";
import { tabBarHeight } from "@/constants/layout";
import { useSettingsStore } from "@/store/useSettingsStore";
import { useUnsavedBarStore } from "@/store/useUnsavedBarStore";

/** Where the content of a tab ends: above the tab bar and the line about unsaved changes. */
export function useTabBarInset() {
  const insets = useSafeAreaInsets();
  const labels = useSettingsStore((state) => state.tabBarLabels);
  const unsaved = useUnsavedBarStore((state) => state.height);
  return tabBarHeight(insets.bottom, labels) + unsaved;
}
