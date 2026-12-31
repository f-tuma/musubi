import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { TextTree } from "../src/area";
import { LANGUAGES, SOURCE_LANGUAGE, type Language } from "../src/languages";

export const PACKAGE = fileURLToPath(new URL("..", import.meta.url));
const FORMS = ["zero", "one", "two", "few", "many", "other"];

export type Entry = {
  /** The key with its plural ending, as the file has it. */
  key: string;
  /** The key the code uses. */
  base: string;
  form?: string;
  text: string;
  values: string[];
};

export const areasOf = (language: string) =>
  readdirSync(`${PACKAGE}/locales/${language}`).map((file) => file.replace(/\.json$/, "")).sort();

export const readArea = (language: string, area: string) =>
  JSON.parse(readFileSync(`${PACKAGE}/locales/${language}/${area}.json`, "utf8")) as TextTree;

export function entries(tree: TextTree, prefix = ""): Entry[] {
  return Object.entries(tree).flatMap(([name, value]) => {
    const key = prefix + name;
    if (typeof value !== "string") return entries(value, `${key}.`);
    const form = FORMS.find((ending) => key.endsWith(`_${ending}`));
    return [
      {
        key,
        base: form ? key.slice(0, -form.length - 1) : key,
        ...(form ? { form } : {}),
        text: value,
        values: [...new Set([...value.matchAll(/\{\{(\w+)(?:, number)?\}\}/g)].map((match) => match[1]!))].sort(),
      },
    ];
  });
}

/** The values each key takes; a plural always takes `count`. */
export function shapes(tree: TextTree) {
  const byKey = new Map<string, Set<string>>();
  for (const { base, form, values } of entries(tree)) {
    const known = byKey.get(base) ?? new Set<string>();
    if (form) known.add("count");
    for (const value of values) known.add(value);
    byKey.set(base, known);
  }
  return byKey;
}

const pluralForms = (language: Language) =>
  new Intl.PluralRules(language).resolvedOptions().pluralCategories as string[];

/** What is wrong with one file of texts, one line each. */
export function problems(language: Language, area: string, tree: TextTree, source: TextTree) {
  const found: string[] = [];
  const at = `${language}/${area}.json`;
  const own = entries(tree);
  const sourceShapes = shapes(source);
  const forms = pluralForms(language);

  if (Object.hasOwn(source, "common")) found.push(`${at}: "common" is the shared area and cannot be a group here`);
  for (const { key, text } of own) {
    if (!text.trim()) found.push(`${at}: ${key} is empty`);
    if (/\{\{|\}\}/.test(text.replace(/\{\{\w+(, number)?\}\}/g, ""))) {
      found.push(`${at}: ${key} has a value that is not {{name}} or {{name, number}}`);
    }
  }
  const plural = new Set(own.filter((entry) => entry.form).map((entry) => entry.base));
  for (const base of plural) {
    if (own.some((entry) => !entry.form && entry.base === base)) found.push(`${at}: ${base} is both a plural and a plain text`);
    for (const form of forms) {
      if (!own.some((entry) => entry.base === base && entry.form === form)) found.push(`${at}: ${base}_${form} is missing`);
    }
  }
  for (const { base, form, key, values } of own) {
    const expected = sourceShapes.get(base);
    if (!expected) {
      found.push(`${at}: ${key} is not in ${SOURCE_LANGUAGE}/${area}.json`);
      continue;
    }
    if (form && !forms.includes(form)) found.push(`${at}: ${key} is a form ${LANGUAGES[language].name} does not have`);
    for (const value of values) if (!expected.has(value)) found.push(`${at}: ${key} uses {{${value}}}, which the source text does not have`);
    // A form such as "one" may leave the number out; nothing else may be lost.
    for (const value of expected) if (value !== "count" && !values.includes(value)) found.push(`${at}: ${key} lost {{${value}}}`);
  }
  const ownKeys = new Set(own.map((entry) => entry.base));
  for (const base of sourceShapes.keys()) if (!ownKeys.has(base)) found.push(`${at}: ${base} is missing`);
  return found;
}
