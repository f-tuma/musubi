/**
 * Renderer-free foundation values shared by Musubi clients.
 *
 * Dimensions are numeric so web can serialize them as px/rem while React
 * Native consumes the same optical values as density-independent points.
 */
export const typeSizes = {
  11: 11,
  12: 12,
  13: 13,
  14: 14,
  15: 15,
  16: 16,
  17: 17,
  18: 18,
  20: 20,
  24: 24,
  28: 28,
  30: 30,
  32: 32,
} as const;

/**
 * Figtree for everything, Bricolage Grotesque at 700 for headings and day
 * numbers. Both ship with the web and the phone.
 */
export const fontFamilies = {
  sans: ["Figtree", "system-ui", "sans-serif"],
  display: ["Bricolage Grotesque", "Figtree", "sans-serif"],
} as const;

export const spacing = {
  1: 4,
  2: 8,
  3: 12,
  4: 16,
  5: 20,
  6: 24,
  7: 28,
  8: 32,
} as const;

/**
 * Half steps of the same grid, for component anatomy only: a checkbox box, a
 * switch thumb, the gap between an icon and its label. Layout never uses them.
 */
export const fineSpacing = {
  0.5: 2,
  1.5: 6,
  2.5: 10,
  3.5: 14,
  4.5: 18,
  5.5: 22,
} as const;

/**
 * Layout steps beyond the component spacing scale: panel widths, empty-state
 * offsets, page gutters. Keys continue the same 4 px unit, so `10` is 40 px on
 * the web exactly as it would be as a spacing step. Components keep to
 * `spacing`; only layout reaches for these.
 */
export const layoutSpacing = {
  9: 36,
  10: 40,
  12: 48,
  14: 56,
  16: 64,
  20: 80,
  24: 96,
  32: 128,
  40: 160,
  48: 192,
  64: 256,
  80: 320,
  96: 384,
} as const;

/**
 * Corners by role. A surface that holds others is rounder than what it holds.
 */
export const radii = {
  bar: 8,
  block: 9,
  profile: 10,
  row: 11,
  button: 12,
  column: 13,
  control: 14,
  steps: 16,
  panel: 18,
  surface: 21,
  pill: 999,
} as const;

/** The phone draws the same roles rounder, for bigger targets held closer. */
export const nativeRadii = {
  weekBar: 7,
  weekBlock: 8,
  free: 16,
  profile: 18,
  block: 20,
  row: 22,
  button: 22,
  control: 24,
  surface: 30,
  sheet: 32,
  pill: 999,
} as const;

/**
 * Only for what really lies above the content: a window or search, a lifted
 * block, a label at a drag. Cards and rows have none. The same in both schemes.
 */
export const shadows = {
  floating: { color: "#14213d40", offsetX: 0, offsetY: 16, blur: 50, spread: 0 },
  lifted: { color: "#14213d4d", offsetX: 0, offsetY: 10, blur: 22, spread: 0 },
  hint: { color: "#14213d2e", offsetX: 0, offsetY: 4, blur: 14, spread: 0 },
} as const;

export const controlHeights = {
  pointer: {
    control: 44,
    compact: 38,
  },
  touch: {
    control: 48,
    compact: 44,
  },
} as const;

export const componentDimensions = {
  rowMinHeight: 62,
  railItemWidth: 66,
  railItemHeight: 62,
  railStep: 70,
  profileRow: 30,
  profileRowTouch: 44,
  eventMinHeight: 22,
  allDayBar: 24,
  weekBarNative: 19,
  weekBarNativeTwoLines: 29,
  weekHourNative: 42,
  weekHourGutterNative: 21,
  weekColumnNative: 50,
  weekColumnNativeLargeText: 120,
  tabBarNative: 64,
} as const;

/**
 * Shared motion roles with platform-tuned durations in milliseconds.
 * Native transitions need slightly longer to read through touch feedback.
 */
export const motionDurations = {
  web: {
    panel: 120,
    fast: 140,
    standard: 220,
    slow: 300,
  },
  native: {
    panel: 160,
    fast: 160,
    standard: 260,
    slow: 320,
  },
} as const;

export type TypeSize = keyof typeof typeSizes;
export type SpacingStep = keyof typeof spacing;
export type LayoutSpacingStep = keyof typeof layoutSpacing;
export type RadiusName = keyof typeof radii;
export type ShadowName = keyof typeof shadows;
export type FontRole = keyof typeof fontFamilies;
export type MotionRole = keyof (typeof motionDurations)["web"];
