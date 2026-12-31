import { createContext, createElement, Fragment, useContext, type ReactNode } from "react";
import type { Area } from "./area";
import { formatFor } from "./format";
import { SOURCE_LANGUAGE, type Language } from "./languages";
import { textFor } from "./text";

const LanguageContext = createContext<Language>(SOURCE_LANGUAGE);

/** Sets the language below it. Call `loadLanguage` first, on the server too. */
export const LanguageProvider = LanguageContext.Provider;

export const useLanguage = () => useContext(LanguageContext);

/** `const t = useText(settings)`, then `t("general.theme")`. */
export const useText = <Texts>(area: Area<Texts>) => textFor(useContext(LanguageContext), area);

/** Dates, times, numbers and lists in the language on show. */
export const useFormat = () => formatFor(useContext(LanguageContext));

const SLOT = "\u0000";

/**
 * A sentence with an element inside, so a language can put it where it belongs:
 * `withNode((option) => t("share", { option }), <strong>…</strong>)`.
 */
export function withNode(text: (slot: string) => string, node: ReactNode) {
  const [before, after] = text(SLOT).split(SLOT);
  return createElement(Fragment, null, before, node, after);
}
