import { common } from "./areas/common";
import { dateFormat, numberFormat } from "./intl";
import type { Language } from "./languages";
import { textFor } from "./text";

/** Dates, times, numbers and lists as one language writes them. */
export const formatFor = (language: Language) => ({
  date: (value: Date | number, options: Intl.DateTimeFormatOptions) => dateFormat(language, options).format(value),
  number: (value: number, options?: Intl.NumberFormatOptions) => numberFormat(language, options).format(value),
  /** "a, b and c". From the catalogue, because Hermes has no `Intl.ListFormat`. */
  list(items: readonly string[]) {
    const t = textFor(language, common);
    const [first = "", ...rest] = items;
    return rest.reduce(
      (before, next, index) =>
        index === rest.length - 1 ? t("list.last", { before, next }) : t("list.more", { before, next }),
      first,
    );
  },
});
