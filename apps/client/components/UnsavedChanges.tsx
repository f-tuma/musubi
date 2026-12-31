import { spacing, typeSizes } from "@musubi/design-system";
import { useEffect, useState } from "react";
import { ScrollView, Text, View } from "react-native";
import { ErrorText } from "@/components/ui/ErrorText";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { BottomSheetFrame } from "@/components/ui/BottomSheetFrame";
import { Btn } from "@/components/ui/Btn";
import { ModalPortal } from "@/components/ui/ModalPortal";
import { Tap } from "@/components/ui/Tap";
import { tabBarHeight } from "@/constants/layout";
import { colors, fonts, styles } from "@/constants/theme";
import { useModalAnimation } from "@/hooks/useModalAnimation";
import { unsavedErrorText, useUnsavedChanges, type Choice, type UnsavedEntry } from "@/hooks/useUnsavedChanges";
import { useSettingsStore } from "@/store/useSettingsStore";
import { useUnsavedBarStore } from "@/store/useUnsavedBarStore";

const copy = () => ({ color: colors.textSecondary, fontFamily: fonts.sans, fontSize: typeSizes[13] });

function Entry({ entry, onLeave }: { entry: UnsavedEntry; onLeave: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const { drop, fields, keep, reason, title } = entry;

  async function decide(choice: Choice) {
    if (choice.opens) onLeave();
    setBusy(true);
    setError(undefined);
    try { await choice.act(); }
    catch (cause) { setError(unsavedErrorText(cause)); }
    finally { setBusy(false); }
  }

  return <View style={{ borderBottomColor: colors.borderSubtle, borderBottomWidth: 1, gap: spacing[3], paddingVertical: spacing[4] }}>
    <View style={{ gap: spacing[1] }}>
      <Text accessibilityRole="header" style={{ color: colors.textPrimary, fontFamily: fonts.sansSemibold, fontSize: typeSizes[15] }}>{title}</Text>
      <Text style={copy()}>{reason}</Text>
    </View>
    {fields.map(({ label, mine, name, theirs }) => <View key={name} style={{ gap: spacing[1] }}>
      <Text style={styles.sectionLabel}>{label}</Text>
      <Text selectable style={[copy(), { color: colors.textPrimary }]}>{theirs === undefined ? mine : `Yours: ${mine}`}</Text>
      {theirs === undefined ? null : <Text selectable style={[copy(), { color: colors.textPrimary }]}>{`Theirs: ${theirs}`}</Text>}
    </View>)}
    {error ? <ErrorText>{error}</ErrorText> : null}
    <View style={{ flexDirection: "row", gap: spacing[2] }}>
      <Btn disabled={busy} label={drop.label} onPress={() => { void decide(drop); }} style={{ flex: 1 }} variant="secondary" />
      {keep ? <Btn label={keep.label} loading={busy} onPress={() => { void decide(keep); }} style={{ flex: 1 }} /> : null}
    </View>
  </View>;
}

function UnsavedSheet({ entries, onClose, onLeave }: { entries: readonly UnsavedEntry[]; onClose: () => void; onLeave?: () => void }) {
  const motion = useModalAnimation(true, onClose);
  const insets = useSafeAreaInsets();
  return <ModalPortal onRequestClose={motion.handleClose} visible>
    <BottomSheetFrame header={<Text accessibilityRole="header" style={[styles.modalTitle, { paddingHorizontal: spacing[5] }]}>Unsaved changes</Text>}
      motion={motion} onClose={motion.handleClose}>
      <ScrollView contentContainerStyle={{ paddingBottom: Math.max(spacing[5], insets.bottom), paddingHorizontal: spacing[5] }}>
        {entries.map((entry) => <Entry entry={entry} key={entry.key} onLeave={() => { motion.handleClose(); onLeave?.(); }} />)}
      </ScrollView>
    </BottomSheetFrame>
  </ModalPortal>;
}

/**
 * Changes that the server did not take. However many there are, they are one
 * line above the tab bar; the sheet keeps what the person entered until they
 * decide about it. The content of the tabs ends above the line. A window that
 * covers the tab bar shows the line itself: `inline` puts it where it is rendered,
 * and `onLeave` closes that window when a choice opens the item.
 */
export function UnsavedChanges({ inline = false, onLeave }: { inline?: boolean; onLeave?: () => void }) {
  const { discard, entries, notice, tryNow } = useUnsavedChanges();
  const [reviewing, setReviewing] = useState(false);
  if (reviewing && !entries.length) setReviewing(false);
  const insets = useSafeAreaInsets();
  const tabBarLabels = useSettingsStore((state) => state.tabBarLabels);
  const rests = !inline && Boolean(notice);
  useEffect(() => {
    if (rests) return () => useUnsavedBarStore.setState({ height: 0 });
  }, [rests]);
  if (!notice) return null;
  let action = { label: "Try now", run: () => { void tryNow(); } };
  if (discard) action = { label: "Discard", run: discard };
  else if (entries.length) action = { label: "Review", run: () => setReviewing(true) };

  return <>
    <View accessibilityLiveRegion="polite" onLayout={inline ? undefined : ({ nativeEvent }) => {
      useUnsavedBarStore.setState({ height: nativeEvent.layout.height });
    }} style={{
      alignItems: "center", backgroundColor: colors.surfaceSunken, borderTopColor: colors.borderMedium, borderTopWidth: 1,
      flexDirection: "row", gap: spacing[3], paddingLeft: spacing[4],
      ...(!inline && { bottom: tabBarHeight(insets.bottom, tabBarLabels), left: 0, position: "absolute", right: 0 }),
    }}>
      <Text numberOfLines={3} style={[copy(), { color: colors.textPrimary, flex: 1, paddingVertical: spacing[2] }]}>{notice}</Text>
      <Tap accessibilityRole="button" onPress={action.run} style={{ justifyContent: "center", minHeight: 48, paddingHorizontal: spacing[4] }}>
        <Text style={{ color: colors.accentPrimary, fontFamily: fonts.sansSemibold, fontSize: typeSizes[13] }}>{action.label}</Text>
      </Tap>
    </View>
    {reviewing ? <UnsavedSheet entries={entries} onClose={() => setReviewing(false)} onLeave={onLeave} /> : null}
  </>;
}
