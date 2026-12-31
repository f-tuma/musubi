import { parseColor } from "./contrast";
import {
  controlHeights,
  fineSpacing,
  layoutSpacing,
  nativeRadii,
  spacing,
  typeSizes,
} from "./foundation-tokens";
import { themeTokens, type ThemeScheme } from "./theme-tokens";

/**
 * Appearance contract shared by Musubi's home-screen widgets. Values keep the
 * same optical roles as the app; native renderers supply their own units and
 * supported fonts. RemoteViews use the system sans rather than the app's own
 * font assets, so metadata retains the readable 12-point step.
 */
export const widgetTokens = {
  layout: {
    minListWidth: 180,
    minListHeight: 180,
    minCalendarWidth: 250,
    minCalendarHeight: 280,
    inset: spacing[4],
    radius: nativeRadii.surface,
    rowRadius: nativeRadii.row,
    headerHeight: controlHeights.touch.control,
    controlSize: controlHeights.touch.compact,
    // Named control symbols are icons, so their visual size uses dp while
    // user-facing words keep scalable sp sizing in the type contract below.
    controlGlyphSize: typeSizes[24],
    // Vectors fill their box more fully than font glyphs.
    controlIconSize: typeSizes[18],
    footerHeight: controlHeights.touch.compact,
    taskCheckSize: typeSizes[18],
    metaIconSize: typeSizes[12],
    groupHeight: spacing[6],
    minGroupedListHeight: layoutSpacing[64],
    dividerWidth: 1,
    headerActionGap: spacing[1],
    rowHeight: controlHeights.touch.control,
    // WidgetKit margins leave less vertical space in small/medium families.
    iosHeaderHeight: spacing[8],
    iosFooterHeight: spacing[6],
    iosRowHeight: controlHeights.pointer.compact,
    rowGap: spacing[1],
    contentGap: spacing[2],
    stripeWidth: fineSpacing[0.5],
    timeColumnWidth: controlHeights.touch.control,
    timeColumnWideWidth: layoutSpacing[24],
    calendarWeekdayHeight: spacing[6],
    calendarDotRowHeight: spacing[2],
    calendarDotSize: spacing[1],
    calendarDotGap: fineSpacing[0.5],
    calendarDotGroupWidth: spacing[4],
    calendarNumberAreaHeight: spacing[6],
    calendarTodaySize: spacing[6],
    // Larger slots retain full text height; empty all-day lanes use this same
    // geometry so continuation bars do not jump between rows.
    calendarPillHeight: spacing[5],
    calendarPillGap: fineSpacing[0.5],
    calendarPillInset: spacing[1],
    calendarPillRadius: nativeRadii.weekBar,
    // A ring, so today never looks like another event.
    calendarTodayRingWidth: fineSpacing[0.5],
    calendarOverflowHeight: spacing[3],
    yearWidth: spacing[8],
    yearHeight: spacing[6],
  },
  type: {
    titleSize: typeSizes[14],
    headerTitleSize: typeSizes[18],
    metaSize: typeSizes[12],
    groupSize: typeSizes[11],
    dateSize: typeSizes[12],
    statusSize: typeSizes[12],
    monthTitleSize: typeSizes[20],
    markSize: typeSizes[24],
    calendarDaySize: typeSizes[13],
    calendarNumberSize: typeSizes[12],
    calendarPillSize: typeSizes[11],
    calendarOverflowSize: typeSizes[11],
    yearSize: typeSizes[16],
  },
  // Feedback is decoration rather than a text-bearing surface.
  pressFeedbackOpacity: 0.25,
} as const;

function palette(scheme: ThemeScheme) {
  const theme = themeTokens[scheme];
  const { rgb } = parseColor(theme.textPrimary);
  return {
    surface: theme.surfacePanel,
    surfaceRaised: theme.surfaceRaised,
    foreground: theme.textPrimary,
    foregroundSecondary: theme.textSecondary,
    accent: theme.accentPrimary,
    // The ring around today. The day number inside keeps the foreground.
    today: theme.nowLine,
    controlFill: theme.controlFill,
    onControl: theme.controlOnFill,
    line: theme.borderSubtle,
    dayFeedback: `rgba(${rgb.join(", ")}, ${widgetTokens.pressFeedbackOpacity})`,
    // The app sends one of the ten calendar colours, all of which take the dark
    // text. The light one is for a snapshot saved by an older version.
    pillInk: themeTokens.light.textPrimary,
    pillInkLight: themeTokens.light.controlOnFill,
  };
}

export const widgetThemeTokens = {
  light: palette("light"),
  dark: palette("dark"),
} as const;
