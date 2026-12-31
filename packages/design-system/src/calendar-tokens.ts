import {
  CALENDAR_SHAPES,
  MUSUBI_CALENDAR_COLORS,
  type CalendarColorName,
  type CalendarShape,
} from "@musubi/types";
import { parseColor } from "./contrast";
import type { ThemeScheme } from "./theme-tokens";

/**
 * How the ten calendar colours are drawn. The flat value is the one stored and
 * sent to providers, so it comes from `@musubi/types` and is the same in both
 * schemes; everything here is drawing only and is never saved.
 *
 * `top` and `bottom` are the gradient of what is still ahead, `past` is the
 * finished colour of what is over (never an opacity), and `ink` / `pastInk` are
 * the text on them.
 */
type CalendarShades = Record<"top" | "bottom" | "past" | "ink" | "pastInk", string>;

const shades = {
  light: {
    sky: { top: "#8fc1fe", bottom: "#82b7f8", past: "#c2dcfc", ink: "#0a2a52", pastInk: "#0a2a52" },
    coral: { top: "#ff9c84", bottom: "#f89078", past: "#f7cac2", ink: "#43140a", pastInk: "#43140a" },
    sun: { top: "#ffd764", bottom: "#f9cc41", past: "#f7e5aa", ink: "#3f2e00", pastInk: "#3f2e00" },
    mint: { top: "#8bdfb6", bottom: "#81d5ac", past: "#c1e9da", ink: "#083a22", pastInk: "#083a22" },
    orchid: { top: "#eea6ee", bottom: "#e49ce4", past: "#eed0f3", ink: "#45104a", pastInk: "#45104a" },
    lime: { top: "#c9e167", bottom: "#bfd75d", past: "#ddeab6", ink: "#2b3500", pastInk: "#2b3500" },
    aqua: { top: "#7cdbe7", bottom: "#72d1dd", past: "#bbe8f0", ink: "#06363d", pastInk: "#06363d" },
    rose: { top: "#ffafc6", bottom: "#f9a2bc", past: "#f7d2e1", ink: "#4d0f26", pastInk: "#4d0f26" },
    apricot: { top: "#ffb971", bottom: "#f9ad5e", past: "#f7d7b7", ink: "#452200", pastInk: "#452200" },
    sand: { top: "#d9c8a6", bottom: "#cfbe9c", past: "#e4dfd2", ink: "#3a2f16", pastInk: "#3a2f16" },
  },
  dark: {
    sky: { top: "#88bdfe", bottom: "#7fb3f4", past: "#3e587d", ink: "#0a2a52", pastInk: "#eef3fb" },
    coral: { top: "#fe967d", bottom: "#f48d74", past: "#684a4e", ink: "#43140a", pastInk: "#eef3fb" },
    sun: { top: "#ffd249", bottom: "#f5c83c", past: "#695f3c", ink: "#3f2e00", pastInk: "#eef3fb" },
    mint: { top: "#87dbb2", bottom: "#7dd1a9", past: "#3d6361", ink: "#083a22", pastInk: "#eef3fb" },
    orchid: { top: "#eaa2ea", bottom: "#e099e0", past: "#614e76", ink: "#45104a", pastInk: "#eef3fb" },
    lime: { top: "#c5dd63", bottom: "#bbd359", past: "#546345", ink: "#2b3500", pastInk: "#eef3fb" },
    aqua: { top: "#78d7e3", bottom: "#6ecdd9", past: "#386173", ink: "#06363d", pastInk: "#eef3fb" },
    rose: { top: "#ffa8c2", bottom: "#f59fb8", past: "#695067", ink: "#4d0f26", pastInk: "#eef3fb" },
    apricot: { top: "#ffb364", bottom: "#f5a95a", past: "#695445", ink: "#452200", pastInk: "#eef3fb" },
    sand: { top: "#d5c4a2", bottom: "#cbba99", past: "#595a5c", ink: "#3a2f16", pastInk: "#eef3fb" },
  },
} as const satisfies Record<ThemeScheme, Record<CalendarColorName, CalendarShades>>;

export type CalendarColorTokens = CalendarShades & { flat: string };

function withFlat(scheme: ThemeScheme) {
  return Object.fromEntries(
    MUSUBI_CALENDAR_COLORS.map(({ name, hex }) => [
      name,
      { flat: hex.toLowerCase(), ...shades[scheme][name] },
    ]),
  ) as Record<CalendarColorName, CalendarColorTokens>;
}

export const calendarTokens = {
  light: withFlat("light"),
  dark: withFlat("dark"),
} as const;

/** Hue and strength of a colour, without how light it is (OKLab a and b). */
function tint(color: string): readonly [number, number] | null {
  let rgb;
  try {
    rgb = parseColor(color).rgb;
  } catch {
    return null;
  }
  const [red, green, blue] = rgb.map((channel) => {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  const l = Math.cbrt(0.4122214708 * red + 0.5363325363 * green + 0.0514459929 * blue);
  const m = Math.cbrt(0.2119034982 * red + 0.6806995451 * green + 0.1073969566 * blue);
  const s = Math.cbrt(0.0883024619 * red + 0.2817188376 * green + 0.6299787005 * blue);
  return [
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

const paletteTints = MUSUBI_CALENDAR_COLORS.map(({ name, hex }) => ({
  name,
  tint: tint(hex)!,
}));

/**
 * Which of the ten colours stands for a stored one.
 *
 * Google, Apple and Outlook allow any colour, and so did older versions of
 * Musubi. All ten are about equally light, so only hue and strength are
 * compared: a dark blue is shown as `sky`, not as whichever of the ten happens
 * to be darkest. The stored colour itself is left alone; it is only written
 * when the owner picks another one. A value that is no colour is shown as the
 * first of the ten.
 */
export function nearestCalendarColor(stored: string): CalendarColorName {
  const wanted = tint(stored);
  if (!wanted) return paletteTints[0]!.name;
  let nearest = paletteTints[0]!;
  let shortest = Infinity;
  for (const candidate of paletteTints) {
    const distance = Math.hypot(
      wanted[0] - candidate.tint[0],
      wanted[1] - candidate.tint[1],
    );
    if (distance < shortest) {
      nearest = candidate;
      shortest = distance;
    }
  }
  return nearest.name;
}

/** The flat colour a stored calendar colour is shown in, and the text on it. */
export function calendarPigment(stored: string): {
  name: CalendarColorName;
  color: string;
  ink: string;
} {
  const name = nearestCalendarColor(stored);
  const { flat, ink } = calendarTokens.light[name];
  return { name, color: flat, ink };
}

/**
 * Shapes for the calendars of one person that have none yet. Those with a shape
 * keep it.
 *
 * Two calendars shown in the same colour are told apart by shape alone, so the
 * shape least used in that colour comes first, then the one least used at all,
 * then the order of `CALENDAR_SHAPES`. Every server and client gives out shapes
 * with this one function, so the same list always gets the same shapes.
 */
export function assignCalendarShapes(
  calendars: readonly { id: string; color: string; shape?: CalendarShape | null }[],
): Map<string, CalendarShape> {
  const used: { color: CalendarColorName; shape: CalendarShape }[] = [];
  for (const { color, shape } of calendars) {
    if (shape) used.push({ color: nearestCalendarColor(color), shape });
  }
  const assigned = new Map<string, CalendarShape>();
  for (const calendar of calendars) {
    if (calendar.shape) continue;
    const color = nearestCalendarColor(calendar.color);
    const uses = (shape: CalendarShape) => {
      const same = used.filter((entry) => entry.shape === shape);
      return [same.filter((entry) => entry.color === color).length, same.length] as const;
    };
    const [shape] = [...CALENDAR_SHAPES].sort((a, b) => {
      const [inColorA, allA] = uses(a);
      const [inColorB, allB] = uses(b);
      return inColorA - inColorB || allA - allB;
    });
    used.push({ color, shape: shape! });
    assigned.set(calendar.id, shape!);
  }
  return assigned;
}
