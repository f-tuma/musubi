import { z } from "zod";

/** The parts of Musubi a person can turn off, and the services a server can offer. */
export const PARTS = ["calendar", "tasks", "people"] as const;
export type Part = (typeof PARTS)[number];

/**
 * The parts a person turned off on one kind of device. What is hidden is kept,
 * not what is shown, so a part added later starts on. The names are plain text:
 * a client older than a part must still be able to read the settings.
 */
export const HiddenPartsSchema = z.array(z.string().min(1).max(32)).max(32)
  .refine((hidden) => PARTS.some((part) => !hidden.includes(part)), { message: "The last part cannot be turned off." });

/**
 * The parts to show, given what the person turned off and what the server
 * offers (`services` in GET /server; a server without the field offers all).
 * When the server has stopped offering the last part the person kept, everything
 * it still offers is shown rather than nothing.
 */
export function visibleParts(hidden: readonly string[] | null | undefined, offered: readonly string[] = PARTS): Part[] {
  const here = PARTS.filter((part) => offered.includes(part));
  const shown = here.filter((part) => !hidden?.includes(part));
  return shown.length ? shown : here;
}

/**
 * The parts one app shows: `offered` are those it has a place for (`built`, in
 * its order) that the server offers too, and `shown` those left after the
 * person's choice for this device. Neither is ever empty, so an app older than
 * the only part left still shows what it can.
 */
export function partsOf(built: readonly Part[], services: readonly string[] | undefined, hidden: readonly string[] | null | undefined): { offered: Part[]; shown: Part[] } {
  const here = built.filter((part) => !services || services.includes(part));
  const offered = here.length ? here : [...built];
  const shown = offered.filter((part) => !hidden?.includes(part));
  return { offered, shown: shown.length ? shown : offered };
}
