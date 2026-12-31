import { calendarTokens } from "./calendar-tokens";
import {
  componentDimensions,
  controlHeights,
  fontFamilies,
  motionDurations,
  nativeRadii,
  radii,
  shadows,
  spacing,
  typeSizes,
} from "./foundation-tokens";
import { themeTokens, type ThemeScheme } from "./theme-tokens";

/**
 * Musubi's tokens in the W3C design-tokens shape, for a design tool to import.
 *
 * Only the token layer travels. Components and screens do not: a design tool can
 * redraw them but nothing keeps the drawing and the code in step, whereas these
 * values are the same handful of numbers and colours on both sides — so they can
 * be edited over there and read back here without either copy drifting.
 *
 * Leaf keys are the token names exactly as the code spells them
 * (`light.surfaceCanvas`, not `light.surface.canvas`), so reading the file back
 * needs no mapping table and cannot silently rename anything.
 */

type Token = {
  $type: "color" | "dimension" | "duration" | "fontFamily" | "shadow";
  $value: string | readonly string[] | Record<string, string>;
};
type TokenGroup = { [key: string]: Token | TokenGroup };

function color(value: string): Token {
  return { $type: "color", $value: value };
}

function colors(scheme: ThemeScheme): TokenGroup {
  return Object.fromEntries(
    Object.entries(themeTokens[scheme]).map(([name, value]) => [name, color(value)]),
  );
}

/** `sky`, `skyTop`, `skyBottom`, `skyPast`, `skyInk`, `skyPastInk`, … */
function calendarColors(scheme: ThemeScheme): TokenGroup {
  return Object.fromEntries(
    Object.entries(calendarTokens[scheme]).flatMap(([name, shades]) =>
      Object.entries(shades).map(([shade, value]) => [
        shade === "flat" ? name : `${name}${shade[0]!.toUpperCase()}${shade.slice(1)}`,
        color(value),
      ]),
    ),
  );
}

function shadowTokens(): TokenGroup {
  return Object.fromEntries(
    Object.entries(shadows).map(([name, { color: tint, ...lengths }]) => [
      name,
      {
        $type: "shadow",
        $value: {
          color: tint,
          ...Object.fromEntries(
            Object.entries(lengths).map(([length, value]) => [length, `${value}px`]),
          ),
        },
      } satisfies Token,
    ]),
  );
}

function dimensions(values: Record<string, number>): TokenGroup {
  return Object.fromEntries(
    Object.entries(values).map(([name, value]) => [
      name,
      { $type: "dimension", $value: `${value}px` } satisfies Token,
    ]),
  );
}

function durations(values: Record<string, number>): TokenGroup {
  return Object.fromEntries(
    Object.entries(values).map(([name, value]) => [
      name,
      { $type: "duration", $value: `${value}ms` } satisfies Token,
    ]),
  );
}

export function penpotTokens(): TokenGroup {
  return {
    // Purpose-named and per scheme, which is how the code stores them: a design
    // tool's own theme switch then maps onto the two sets rather than onto two
    // unrelated palettes.
    dark: colors("dark"),
    light: colors("light"),
    calendarDark: calendarColors("dark"),
    calendarLight: calendarColors("light"),
    // Scheme-independent, so they sit outside both.
    motion: durations(motionDurations.web),
    motionNative: durations(motionDurations.native),
    radius: dimensions(radii),
    radiusNative: dimensions(nativeRadii),
    size: dimensions({
      ...componentDimensions,
      controlPointer: controlHeights.pointer.control,
      controlPointerCompact: controlHeights.pointer.compact,
      controlTouch: controlHeights.touch.control,
      controlTouchCompact: controlHeights.touch.compact,
    }),
    spacing: dimensions(spacing),
    text: dimensions(typeSizes),
    font: Object.fromEntries(
      Object.entries(fontFamilies).map(([role, families]) => [
        role,
        { $type: "fontFamily", $value: families } satisfies Token,
      ]),
    ),
    shadow: shadowTokens(),
  };
}

type Leaf = { $value?: unknown };

/**
 * Every leaf with a `$value`, keyed by its dotted path.
 *
 * Walked rather than indexed, because a design tool is free to nest differently,
 * reorder, or add `$description` on the way out. Only the leaves are the
 * agreement, and only their paths have to match.
 */
export function flattenTokens(
  node: unknown,
  path: string[] = [],
): Map<string, string> {
  const found = new Map<string, string>();
  if (typeof node !== "object" || node === null) return found;

  const value = (node as Leaf).$value;
  if (value !== undefined) {
    found.set(
      path.join("."),
      typeof value === "string" ? value.toLowerCase() : JSON.stringify(value),
    );
    return found;
  }

  for (const [key, child] of Object.entries(node)) {
    // `$type`, `$description` and anything else the spec puts beside a value.
    if (key.startsWith("$")) continue;
    for (const [leafPath, leafValue] of flattenTokens(child, [...path, key])) {
      found.set(leafPath, leafValue);
    }
  }

  return found;
}
