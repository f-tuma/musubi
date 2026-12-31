import { LANGUAGES, type Language } from "./languages";

const cache = new Map<string, Intl.DateTimeFormat | Intl.NumberFormat>();

function cached<Formatter extends Intl.DateTimeFormat | Intl.NumberFormat>(id: string, make: () => Formatter) {
  const known = cache.get(id) as Formatter | undefined;
  if (known) return known;
  const formatter = make();
  cache.set(id, formatter);
  return formatter;
}

export const dateFormat = (language: Language, options: Intl.DateTimeFormatOptions) =>
  cached(`date ${language} ${JSON.stringify(options)}`, () => new Intl.DateTimeFormat(LANGUAGES[language].locale, options));

export const numberFormat = (language: Language, options: Intl.NumberFormatOptions = {}) =>
  cached(`number ${language} ${JSON.stringify(options)}`, () => new Intl.NumberFormat(LANGUAGES[language].locale, options));
