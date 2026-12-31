import { contrastRatio } from "./contrast";
import type { CalendarColorTokens } from "./calendar-tokens";
import type { ThemeTokenName, ThemeTokens } from "./theme-tokens";

/**
 * What a Musubi palette has to prove about itself.
 *
 * Lives apart from the test because two things ask the question: the suite, for
 * the palette in the repository, and `scripts/check-tokens.ts`, for a palette
 * edited in a design tool before it is allowed in. One set of rules, so a colour
 * cannot pass on the way in and fail on the way out.
 */

/** Every surface a piece of text can land on. */
const surfaceRoles = [
  "surfaceCanvas",
  "surfacePanel",
  "surfaceRaised",
  "surfaceSunken",
  "surfaceOverlay",
  "surfaceToday",
  "surfaceRow",
  "surfaceRowDone",
  "surfaceQuiet",
  "surfaceUnloaded",
] as const;

/** Text on surfaces. Small text has no large-text exemption: 4.5:1 flat. */
const textRoles = ["textPrimary", "textSecondary"] as const;

/** Text allowed on one kind of place only, with that place. */
const textPairs = [
  ["accentPrimary", "surfacePanel"],
  ["accentPrimary", "surfaceOverlay"],
  ["statusAccepted", "surfacePanel"],
  ["textPrimary", "surfaceAvatar"],
  ["accentOnPrimary", "accentPrimary"],
  ["controlOnFill", "controlFill"],
  ["textOnSelectedSecondary", "controlFill"],
  ["busyOutsideText", "busyOutsideFill"],
  ["busyPrivateText", "busyPrivateFill"],
] as const;

/** Marks without words that carry meaning: 3:1 is enough, less is not. */
const markPairs = [
  ["nowLine", "surfaceToday"],
  ["nowLine", "surfaceSunken"],
  ["borderStrong", "surfaceRow"],
] as const;

/**
 * Every way the palette breaks, said in full rather than at the first failure —
 * somebody adjusting colours wants the list, not one line at a time.
 */
export function paletteFailures(
  scheme: string,
  tokens: ThemeTokens,
): string[] {
  const failures: string[] = [];
  const ratio = (foreground: string, background: string) =>
    contrastRatio(foreground, background);

  const require = (
    minimum: number,
    kind: string,
    foreground: ThemeTokenName,
    background: ThemeTokenName,
  ) => {
    const measured = ratio(tokens[foreground], tokens[background]);
    if (measured < minimum) {
      failures.push(
        `${scheme}.${foreground} on ${background} is ${measured.toFixed(2)}:1 — ${kind} needs ${minimum}:1`,
      );
    }
  };

  for (const text of textRoles) {
    for (const surface of surfaceRoles) require(4.5, "text", text, surface);
  }
  for (const [text, place] of textPairs) require(4.5, "text", text, place);
  for (const [mark, place] of markPairs) require(3, "a mark", mark, place);

  return failures;
}

/** Text on a calendar colour, wherever in its gradient the text lands. */
export function calendarPaletteFailures(
  scheme: string,
  colors: Record<string, CalendarColorTokens>,
): string[] {
  return Object.entries(colors).flatMap(([name, shades]) =>
    (
      [
        ["ink", "flat"],
        ["ink", "top"],
        ["ink", "bottom"],
        ["pastInk", "past"],
      ] as const
    ).flatMap(([ink, fill]) => {
      const measured = contrastRatio(shades[ink], shades[fill]);
      return measured < 4.5
        ? [`${scheme}.${name}: ${ink} on ${fill} is ${measured.toFixed(2)}:1 — text needs 4.5:1`]
        : [];
    }),
  );
}
