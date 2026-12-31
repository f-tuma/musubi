import {
  controlHeights,
  nativeRadii,
  shadows,
  spacing,
  themeTokens,
  typeSizes,
  type ThemeScheme,
  type ThemeTokens,
} from "@musubi/design-system";
import { StyleSheet } from "react-native";
import { SCREEN_HEADER_HEIGHT } from "@/constants/layout";

// One loaded face per weight: React Native does not derive a weight from another.
export const fonts = {
  sans: 'Figtree_400Regular',
  sansSemibold: 'Figtree_600SemiBold',
  display: 'BricolageGrotesque_700Bold',
};

// `colors` and `styles` are MUTABLE singletons: every component reads them at
// render time, so applyTheme() swaps their contents in place and the root
// remount (key={scheme}) repaints the whole app.
// No context/provider plumbing through 30 files.
export const colors: ThemeTokens = { ...themeTokens.dark };

export let activeScheme: ThemeScheme = 'dark';

export function applyTheme(scheme: ThemeScheme) {
  // No same-scheme early return: cheap to reapply, and a guard can wedge
  // after a hot reload leaves activeScheme out of sync with the palette.
  activeScheme = scheme;
  Object.assign(colors, themeTokens[scheme]);
  Object.assign(styles, makeStyles());
}

/** A shadow from the shared set, for what really lies above the content. */
export function nativeShadow(name: keyof typeof shadows) {
  const { color, offsetX, offsetY, blur, spread } = shadows[name];
  return [{ color, offsetX, offsetY, blurRadius: blur, spreadDistance: spread }];
}

/** The platform switch in the app's colours. */
export function switchColors(on: boolean) {
  return {
    ios_backgroundColor: colors.controlOff,
    thumbColor: on ? colors.controlOnFill : themeTokens.light.surfacePanel,
    trackColor: { false: colors.controlOff, true: colors.controlFill },
  };
}

const makeStyles = () => StyleSheet.create({
  screen: {
    flex: 1,
    backgroundColor: colors.surfaceCanvas,
  },
  header: {
    height: SCREEN_HEADER_HEIGHT,
    paddingHorizontal: spacing[4],
    paddingVertical: 6,
    justifyContent: 'center',
    borderBottomWidth: 1,
    borderBottomColor: colors.borderSubtle,
    backgroundColor: colors.surfacePanel,
  },
  screenTitle: {
    fontFamily: fonts.display,
    fontSize: typeSizes[20],
    color: colors.textPrimary,
  },
  pillActive: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderWidth: 1,
    borderColor: colors.controlFill,
    borderRadius: nativeRadii.pill,
    borderCurve: 'continuous',
    paddingHorizontal: spacing[3],
    paddingVertical: 6,
    backgroundColor: colors.controlFill,
  },
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderWidth: 1,
    borderColor: colors.borderSubtle,
    borderRadius: nativeRadii.pill,
    borderCurve: 'continuous',
    paddingHorizontal: spacing[3],
    paddingVertical: 6,
  },
  // A doubled rule adds emphasis without changing the pill's outer geometry.
  pillEmphasized: {
    borderWidth: 2,
    borderColor: colors.textSecondary,
    paddingHorizontal: spacing[3] - 1,
    paddingVertical: 5,
  },
  horizontalPillView: {
    flexDirection: "row",
    gap: 6,
    marginTop: 2
  },
  fab: {
    position: 'absolute',
    right: spacing[4],
    bottom: spacing[4],
    height: controlHeights.touch.compact,
    minWidth: controlHeights.touch.compact,
    paddingHorizontal: spacing[4],
    borderRadius: nativeRadii.pill,
    backgroundColor: colors.controlFill,
    alignItems: 'center',
    justifyContent: 'center',
  },
  fabRemove: {
    position: 'absolute',
    left: spacing[4],
    bottom: spacing[4],
    width: controlHeights.touch.compact,
    height: controlHeights.touch.compact,
    borderRadius: nativeRadii.pill,
    backgroundColor: colors.controlFill,
    alignItems: 'center',
    justifyContent: 'center',
  },
  modalOverlay: {
    flex: 1,
    backgroundColor: colors.scrim,
  },
  modalSheet: {
    position: "absolute",
    bottom: 0,
    left: 0,
    right: 0,
    backgroundColor: colors.surfacePanel,
    borderTopLeftRadius: nativeRadii.sheet,
    borderTopRightRadius: nativeRadii.sheet,
    borderCurve: 'continuous',
    // FIXED dp, not a percentage: with statusBarTranslucent the Modal window's
    // height settles a beat after open — a %-minHeight recomputed against the
    // taller window made short sheets visibly hop upward.
    minHeight: 290,
    maxHeight: '88%',
  },
  modalHandle: {
    width: 36,
    height: 4,
    borderRadius: nativeRadii.pill,
    backgroundColor: colors.sheetHandle,
    alignSelf: 'center',
    marginVertical: 10,
  },
  modalTitleRow: {
    flexDirection: 'row',
    gap: spacing[3],
    alignItems: 'center',
    paddingHorizontal: 22,
    paddingBottom: 14,
    borderBottomWidth: 1,
    borderBottomColor: colors.borderSubtle,
  },
  modalDetailRow: {
    flexDirection: "row",
    gap: 10,
    paddingVertical: 10,
  },
  container: {
    paddingHorizontal: spacing[4],
    paddingVertical: spacing[2],
  },
  fieldContainer: {
    padding: spacing[4],
    borderBottomWidth: 1,
    borderBottomColor: colors.borderSubtle,
  },
  fieldLabel: {
    fontFamily: fonts.sansSemibold,
    fontSize: typeSizes[13],
    color: colors.textSecondary,
    marginBottom: 6,
  },
  sectionLabel: {
    fontFamily: fonts.sansSemibold,
    fontSize: typeSizes[13],
    color: colors.textSecondary,
  },
  fieldValueText: {
    fontFamily: fonts.sans,
    color: colors.textPrimary,
    fontSize: typeSizes[14],
  },
  fieldValueBig: {
    fontFamily: fonts.sans,
    color: colors.textPrimary,
    fontSize: typeSizes[20],
  },
  modalButtons: {
    flexDirection: 'row',
    gap: 10,
    padding: spacing[4],
  },
  modalButtonsColumn: {
    flexDirection: 'column',
    alignSelf: "stretch",
    alignItems: "stretch",
    justifyContent: "flex-end",
    flex: 1,
    gap: 10,
    padding: spacing[4],
  },
  btnPrimary: {
    minHeight: controlHeights.touch.control,
    paddingVertical: spacing[2],
    gap: 6,
    backgroundColor: colors.controlFill,
    borderRadius: nativeRadii.button,
    paddingHorizontal: 13,
    flexDirection: "row",
    justifyContent: "center",
    alignItems: "center",
  },
  btnSecondary: {
    minHeight: controlHeights.touch.control,
    paddingVertical: spacing[2],
    gap: 6,
    backgroundColor: colors.surfaceSunken,
    borderRadius: nativeRadii.button,
    paddingHorizontal: 13,
    flexDirection: "row",
    justifyContent: "center",
    alignItems: 'center',
  },
  btnRemove: {
    minHeight: controlHeights.touch.control,
    paddingVertical: spacing[2],
    gap: 6,
    backgroundColor: colors.accentPrimary,
    borderRadius: nativeRadii.button,
    paddingHorizontal: 13,
    flexDirection: "row",
    justifyContent: "center",
    alignItems: "center",
  },
  btnDisabled: {
    minHeight: controlHeights.touch.control,
    paddingVertical: spacing[2],
    gap: 6,
    backgroundColor: colors.surfaceSunken,
    borderRadius: nativeRadii.button,
    paddingHorizontal: 13,
    flexDirection: "row",
    justifyContent: "center",
    alignItems: "center",
  },
  btnText: {
    flexShrink: 1,
    fontFamily: fonts.sansSemibold,
    fontSize: typeSizes[14],
    textAlign: "center",
  },
  modalTitle: {
    fontFamily: fonts.display,
    fontSize: typeSizes[24],
    color: colors.textPrimary,
  },
  errorText: {
    color: colors.accentPrimary,
    fontFamily: fonts.sans,
    fontSize: typeSizes[12],
  },
  textInput: {
    fontFamily: fonts.sans,
    fontSize: typeSizes[20],
    color: colors.textPrimary,
  },
  colorDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
  },
  calendarCircle: {
    width: 28,
    height: 28,
    borderRadius: nativeRadii.pill,
    borderWidth: 1,
    borderColor: colors.borderMedium,
    position: 'relative',
    marginVertical: 16,
  },
  calendarCircleInner: {
    position: 'absolute',
    inset: 4,
    borderRadius: nativeRadii.pill,
  },
  modalActionBtn: {
    flex: 1,
    alignItems: 'center',
    paddingTop: 15,
    paddingBottom: 15,
  },
  modalActionDivider: {
    backgroundColor: colors.borderSubtle,
    width: 1,
    alignSelf: 'stretch',
  },
  navHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing[5],
    paddingVertical: 14,
    borderBottomWidth: 1,
    borderBottomColor: colors.borderSubtle,
  },
  section: {
    paddingHorizontal: spacing[4],
    marginBottom: spacing[7],
    gap: spacing[3],
  },
  screenActions: {
    flexDirection: 'row',
    gap: 10,
    padding: spacing[4],
    borderTopWidth: 1,
    borderTopColor: colors.borderSubtle,
  },
  timelineRow: {
    flexDirection: 'row',
    paddingVertical: spacing[2],
    borderBottomWidth: 1,
    borderColor: colors.borderSubtle,
  },
  timelineDay: {
    fontFamily: fonts.display,
    fontSize: typeSizes[24],
    color: colors.textPrimary,
  },
  timelineMonth: {
    fontFamily: fonts.sans,
    fontSize: typeSizes[12],
    color: colors.textSecondary,
  },
  timelineTitle: {
    fontFamily: fonts.sans,
    fontSize: typeSizes[14],
    color: colors.textPrimary,
  },
  timelineMeta: {
    fontFamily: fonts.sans,
    fontSize: typeSizes[11],
    color: colors.textSecondary,
  },
});

export const styles = makeStyles();
