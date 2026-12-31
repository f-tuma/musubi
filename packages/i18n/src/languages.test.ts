import assert from "node:assert/strict";
import { test } from "node:test";
import { formatFor, isLanguage, LANGUAGES, type Language } from "./index";
import { loadLanguage } from "./load";

const languages = Object.keys(LANGUAGES) as Language[];

test("every plural rule agrees with Intl, which the phone does not have", () => {
  const counts = [...Array(1_200).keys(), 1.5, 2.5, 0.1, 10_000, 1_000_000];
  for (const language of languages) {
    const intl = new Intl.PluralRules(language);
    for (const count of counts) {
      assert.equal(LANGUAGES[language].plural(count), intl.select(count), `${language} ${count}`);
    }
  }
});

test("every list agrees with Intl, which the phone does not have", async () => {
  // The app's English lists have no comma before "and".
  const regions: Partial<Record<Language, string>> = { en: "en-GB" };
  for (const language of languages) {
    await loadLanguage(language);
    const intl = new Intl.ListFormat(regions[language] ?? language);
    for (const items of [[], ["a"], ["a", "b"], ["a", "b", "c"], ["a", "b", "c", "d"]]) {
      assert.equal(formatFor(language).list(items), intl.format(items), language);
    }
  }
});

test("dates and numbers follow the language", () => {
  const day = new Date(Date.UTC(2026, 11, 30, 14, 5));
  const options = { dateStyle: "long", timeZone: "UTC" } as const;
  assert.equal(formatFor("en").date(day, options), "December 30, 2026");
  assert.equal(formatFor("cs").date(day, options), "30. prosince 2026");
  assert.equal(formatFor("en").number(1234.5), "1,234.5");
  assert.equal(formatFor("cs").number(1234.5), "1\u00a0234,5");
});

test("only a listed language is a language", () => {
  assert.equal(isLanguage("cs"), true);
  assert.equal(isLanguage("toString"), false);
  assert.equal(isLanguage(undefined), false);
});
