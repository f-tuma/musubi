import { spacing, typeSizes } from "@musubi/design-system";
import { useState } from "react";
import { ScrollView, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { BottomSheetFrame } from "@/components/ui/BottomSheetFrame";
import { Btn } from "@/components/ui/Btn";
import { ModalPortal } from "@/components/ui/ModalPortal";
import { Tap } from "@/components/ui/Tap";
import { tabBarHeight } from "@/constants/layout";
import { colors, fonts, styles } from "@/constants/theme";
import { useModalAnimation } from "@/hooks/useModalAnimation";
import { unsavedErrorText, useUnsavedChanges, type UnsavedEntry } from "@/hooks/useUnsavedChanges";
import { resumeChanges } from "@/services/changes";
import { useSettingsStore } from "@/store/useSettingsStore";

const copy = () => ({ color: colors.fg2, fontFamily: fonts.sans, fontSize: typeSizes[13] });

function Entry({ entry }: { entry: UnsavedEntry }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const { drop, fields, keep, reason, title } = entry;

  async function decide() {
    setBusy(true);
    setError(undefined);
    try { await keep.act(); }
    catch (cause) { setError(unsavedErrorText(cause)); }
    finally { setBusy(false); }
  }

  return <View style={{ borderBottomColor: colors.line, borderBottomWidth: 1, gap: spacing[3], paddingVertical: spacing[4] }}>
    <View style={{ gap: spacing[1] }}>
      <Text accessibilityRole="header" style={{ color: colors.fg, fontFamily: fonts.sansMedium, fontSize: typeSizes[15] }}>{title}</Text>
      <Text style={copy()}>{reason}</Text>
    </View>
    {fields.map(({ label, mine, name, theirs }) => <View key={name} style={{ gap: spacing[1] }}>
      <Text style={styles.sectionLabel}>{label}</Text>
      <Text selectable style={[copy(), { color: colors.fg }]}>{theirs === undefined ? mine : `Yours: ${mine}`}</Text>
      {theirs === undefined ? null : <Text selectable style={[copy(), { color: colors.fg }]}>{`Theirs: ${theirs}`}</Text>}
    </View>)}
    {error ? <Text accessibilityRole="alert" style={styles.errorText}>{error}</Text> : null}
    <View style={{ flexDirection: "row", gap: spacing[2] }}>
      <Btn disabled={busy} label={drop.label} onPress={() => { void drop.act(); }} style={{ flex: 1 }} variant="secondary" />
      <Btn label={keep.label} loading={busy} onPress={() => { void decide(); }} style={{ flex: 1 }} />
    </View>
  </View>;
}

function UnsavedSheet({ entries, onClose }: { entries: readonly UnsavedEntry[]; onClose: () => void }) {
  const motion = useModalAnimation(true, onClose);
  const insets = useSafeAreaInsets();
  return <ModalPortal onRequestClose={motion.handleClose} visible>
    <BottomSheetFrame header={<Text accessibilityRole="header" style={[styles.modalTitle, { paddingHorizontal: spacing[5] }]}>Unsaved changes</Text>}
      motion={motion} onClose={motion.handleClose}>
      <ScrollView contentContainerStyle={{ paddingBottom: Math.max(spacing[5], insets.bottom), paddingHorizontal: spacing[5] }}>
        {entries.map((entry) => <Entry entry={entry} key={entry.key} />)}
      </ScrollView>
    </BottomSheetFrame>
  </ModalPortal>;
}

/**
 * Changes that the server did not take. However many there are, they are one
 * line above the tab bar; the sheet keeps what the person entered until they
 * decide about it.
 */
export function UnsavedChanges() {
  const { entries, notice } = useUnsavedChanges();
  const [reviewing, setReviewing] = useState(false);
  if (reviewing && !entries.length) setReviewing(false);
  const insets = useSafeAreaInsets();
  const tabBarLabels = useSettingsStore((state) => state.tabBarLabels);
  if (!notice) return null;
  const action = entries.length ? { label: "Review", run: () => setReviewing(true) } : { label: "Try now", run: resumeChanges };

  return <>
    <View accessibilityLiveRegion="polite" style={{
      alignItems: "center", backgroundColor: colors.bg3, borderTopColor: colors.line3, borderTopWidth: 1, bottom: tabBarHeight(insets.bottom, tabBarLabels),
      flexDirection: "row", gap: spacing[3], left: 0, paddingLeft: spacing[4], position: "absolute", right: 0,
    }}>
      <Text numberOfLines={3} style={[copy(), { color: colors.fg, flex: 1, paddingVertical: spacing[2] }]}>{notice}</Text>
      <Tap accessibilityRole="button" onPress={action.run} style={{ justifyContent: "center", minHeight: 48, paddingHorizontal: spacing[4] }}>
        <Text style={{ color: colors.accent, fontFamily: fonts.sansMedium, fontSize: typeSizes[13] }}>{action.label}</Text>
      </Tap>
    </View>
    {reviewing ? <UnsavedSheet entries={entries} onClose={() => setReviewing(false)} /> : null}
  </>;
}
