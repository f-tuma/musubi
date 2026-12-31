import type { ContactCard } from "./contact";
import { givenName, nameParts, shownName } from "./names";

/**
 * Letters that a language sorts as letters of their own, after the one they
 * start with. The other languages sort them as the plain letter.
 */
const OWN_LETTERS: Record<string, Record<string, string>> = {
  cs: { "c\u030c": "c", "r\u030c": "r", "s\u030c": "s", "z\u030c": "z", ch: "h" },
  sk: { "c\u030c": "c", "s\u030c": "s", "z\u030c": "z", "a\u0308": "a", "o\u0302": "o", ch: "h" },
};

/** Letters without a decomposition into a plain one. */
const PLAIN: Record<string, string> = {
  ß: "ss", æ: "ae", œ: "oe", ø: "o", ł: "l", đ: "d", ð: "d", þ: "th", ı: "i",
};

/** The section a name stands in; `#` holds what has no letter to stand under. */
export const NO_LETTER = "#";

export type SortKey = { key: string; letter: string };

/** Lower case, without accents, with every letter plain. */
export function plainText(text: string): string {
  return text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[ßæœøłđðþı]/g, letter => PLAIN[letter]!);
}

/**
 * A text whose plain comparison sorts names the way a dictionary of `language`
 * does. Made once per name: `Intl.Collator` compares through the system on the
 * phone, which is too slow for thousands of people.
 */
export function sortKey(name: string, language: string): SortKey {
  const own = OWN_LETTERS[language.split("-")[0]!] ?? {};
  const decomposed = name.normalize("NFD").toLowerCase().replace(/['’`.]/g, "").replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim();
  // "~" is after every plain letter: "č" is after all of "c" and before "d".
  const letters = decomposed.match(/ch|\P{M}\p{M}*/gu) ?? [];
  const main = letters.map(letter => {
    const after = own[letter];
    return after ? `${after}~` : letter === "ch" ? "ch" : plainText(letter);
  }).join("");

  const first = letters[0] ?? "";
  const tailored = own[first] !== undefined;
  const plain = tailored ? "" : main.slice(0, 1);
  const letter = tailored ? first.normalize("NFC").replace(/^./u, start => start.toUpperCase())
    : plain.toUpperCase() !== plain ? plain.toUpperCase()
    : NO_LETTER;
  const rank = letter === NO_LETTER ? 2 : tailored || /[a-z]/.test(plain) ? 0 : 1;
  return { key: `${rank}${main}\u0001${decomposed.normalize("NFC")}`, letter };
}

/** Sorted by family name. A card without any name is after all others. */
export function cardSortKey(card: ContactCard, language: string): SortKey {
  if (!givenName(card) && card.kind === "individual" && !card.organizations?.[0]?.name) {
    return { key: `3${shownName(card) ?? ""}`, letter: NO_LETTER };
  }
  const { given, surname } = card.kind === "individual" ? nameParts(card.name) : { given: "", surname: "" };
  return sortKey(`${surname} ${given}`.trim() || shownName(card)!, language);
}

export const compareKeys = (a: { sort: SortKey; id: string }, b: { sort: SortKey; id: string }) =>
  a.sort.key < b.sort.key ? -1 : a.sort.key > b.sort.key ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
