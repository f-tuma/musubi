type PluralForm = Intl.LDMLPluralRule;

type LanguageDefinition = {
  /** What the language calls itself. */
  name: string;
  /** How dates and numbers are written. */
  locale: string;
  /**
   * The CLDR cardinal rule. Written out because Hermes on the phone has no
   * `Intl.PluralRules`; languages.test.ts compares it with the one in Node.
   */
  plural: (count: number) => PluralForm;
};

/** Every language with files in `locales`. Being listed does not offer it to anybody. */
export const LANGUAGES = {
  en: { name: "English", locale: "en-GB", plural: (count) => (count === 1 ? "one" : "other") },
  cs: {
    name: "Čeština",
    locale: "cs-CZ",
    plural: (count) => {
      if (!Number.isInteger(count)) return "many";
      if (count === 1) return "one";
      return count >= 2 && count <= 4 ? "few" : "other";
    },
  },
} as const satisfies Record<string, LanguageDefinition>;

export type Language = keyof typeof LANGUAGES;

/** The language the texts are written in, and what is shown where another lacks one. */
export const SOURCE_LANGUAGE = "en" satisfies Language;

export function isLanguage(value: unknown): value is Language {
  return typeof value === "string" && Object.keys(LANGUAGES).includes(value);
}
