import { providerDisplayName, providerFlavor, type Calendar } from "@musubi/types";
import { common } from "./areas/common";
import type { Language } from "./languages";
import { textFor } from "./text";

/** Where a calendar comes from: the name of its service or server, which no language translates, or what it is. */
export function providerName(language: Language, calendar: Pick<Calendar, "provider" | "serverUrl">) {
  const flavor = providerFlavor(calendar);
  if (flavor === "musubi" && !calendar.serverUrl) return textFor(language, common)("provider.musubi");
  if (flavor === "apple" || flavor === "google" || flavor === "microsoft" || flavor === "musubi") return providerDisplayName(calendar);
  return textFor(language, common)("provider.caldav");
}
