import { SOURCE_LANGUAGE, type Language } from "./languages";
import { addTranslations } from "./text";

const files = {
  cs: () => import("./translations/cs"),
} satisfies Record<Exclude<Language, typeof SOURCE_LANGUAGE>, unknown>;

/** Reads the texts of a language. Until it resolves, `textFor` shows the source ones. */
export async function loadLanguage(language: Language) {
  if (language !== SOURCE_LANGUAGE) addTranslations(language, (await files[language]()).default);
}
