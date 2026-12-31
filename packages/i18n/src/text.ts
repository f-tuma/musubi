import type { Area, TextTree } from "./area";
import { common, type CommonTexts } from "./areas/common";
import { numberFormat } from "./intl";
import { LANGUAGES, SOURCE_LANGUAGE, type Language } from "./languages";

type Arguments<Values> = keyof Values extends never ? [] : [values: Values];

/** An area's own keys, and the shared ones as `common.*`. */
type WithShared<Texts> = Texts & { [Key in keyof CommonTexts as `common.${Key}`]: CommonTexts[Key] };

/** `t("key")`, or `t("key", { name })` where the text has values. */
export type Text<Texts> = <Key extends keyof WithShared<Texts>>(
  key: Key,
  ...values: Arguments<WithShared<Texts>[Key]>
) => string;

const translations = new Map<Language, Record<string, TextTree>>();

/** Makes the texts of a language available. The source language always is. */
export function addTranslations(language: Language, areas: Record<string, TextTree>) {
  translations.set(language, areas);
}

function read(tree: TextTree | undefined, path: string[]): string | undefined {
  let at: string | TextTree | undefined = tree;
  for (const part of path) at = typeof at === "object" ? at[part] : undefined;
  return typeof at === "string" ? at : undefined;
}

function find(language: Language, tree: TextTree | undefined, key: string, count: unknown) {
  if (typeof count !== "number") return read(tree, key.split("."));
  const form = LANGUAGES[language].plural(count);
  return read(tree, `${key}_${form}`.split(".")) ?? read(tree, key.split("."));
}

const VALUE = /\{\{(\w+)(, number)?\}\}/g;

function fill(language: Language, text: string, values: Record<string, number | string>) {
  return text.replace(VALUE, (_, name: string, number?: string) => {
    const value = values[name];
    if (value === undefined) throw new Error(`The text "${text}" needs the value "${name}".`);
    return number ? numberFormat(language).format(Number(value)) : String(value);
  });
}

const made = new WeakMap<object, Map<Language, unknown>>();

/**
 * The texts of one area in one language. The same function every time, so it
 * can be a dependency of a hook. Keys that start with `common.` are read from
 * the shared area. A text missing in the language is shown in the source one.
 */
export function textFor<Texts>(language: Language, from: Area<Texts>): Text<Texts> {
  const byLanguage = made.get(from) ?? new Map<Language, unknown>();
  made.set(from, byLanguage);
  const known = byLanguage.get(language);
  if (known) return known as Text<Texts>;

  const t = (key: string, values: Record<string, number | string> = {}) => {
    const shared = key.startsWith("common.");
    const name = shared ? "common" : from.name;
    const path = shared ? key.slice("common.".length) : key;
    const own = find(language, translations.get(language)?.[name], path, values.count);
    if (own !== undefined) return fill(language, own, values);
    const source = find(SOURCE_LANGUAGE, shared ? common.source : from.source, path, values.count);
    if (source === undefined) throw new Error(`There is no text "${name}: ${path}".`);
    return fill(SOURCE_LANGUAGE, source, values);
  };
  byLanguage.set(language, t);
  return t as Text<Texts>;
}
