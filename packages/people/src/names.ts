import type { ContactCard, Name } from "./contact";

/** "Mgr. Eva Dostálová, Ph.D." without what stands around the name. */
function bareName(full: string) {
  const words = full.split(",")[0]!.trim().split(/\s+/);
  while (words.length > 1 && /^\p{L}{2,}\.$/u.test(words[0]!)) words.shift();
  return words;
}

const text = (value: string | undefined) => value?.trim() || undefined;

const component = (name: Name | undefined, ...kinds: string[]) =>
  text(name?.components?.filter(part => kinds.includes(part.kind)).map(part => part.value.trim()).join(" "));

/**
 * The given and the family name. Where a card has only the whole name, its last
 * word is taken for the family name, and a single word for the given one.
 */
export function nameParts(name: Name | undefined): { given: string; surname: string } {
  const given = component(name, "given", "given2"), surname = component(name, "surname", "surname2");
  if (given || surname) return { given: given ?? "", surname: surname ?? "" };
  const full = text(name?.full);
  if (!full) return { given: "", surname: "" };
  const words = bareName(full);
  return words.length === 1
    ? { given: words[0]!, surname: "" }
    : { given: words.slice(0, -1).join(" "), surname: words.at(-1)! };
}

/** What the card itself calls the person, or null when it has no name at all. */
export function givenName(card: ContactCard): string | null {
  return text(card.name?.full) ?? component(card.name, "title", "given", "given2", "surname", "surname2", "generation", "credential")
    ?? text(card.nicknames?.[0]) ?? null;
}

/** What to show for a card: its name, else its company, address or number. Null when it has none of them. */
export function shownName(card: ContactCard): string | null {
  return givenName(card) ?? text(card.organizations?.[0]?.name)
    ?? text(card.emails?.[0]?.address) ?? text(card.phones?.[0]?.number) ?? null;
}

/** Two capitals, one for a single name, or null where no letter would say anything. */
export function initials(card: ContactCard): string | null {
  const { given, surname } = nameParts(card.name);
  const first = (word: string) => /\p{L}\p{M}*/u.exec(word)?.[0].toUpperCase() ?? "";
  const both = first(given) + first(surname);
  return both || first(givenName(card) ?? text(card.organizations?.[0]?.name) ?? "") || null;
}

/** "Studio Pravda, producer". */
export function workLine(card: ContactCard): string {
  return [text(card.organizations?.[0]?.name), text(card.titles?.[0])].filter(Boolean).join(", ");
}
