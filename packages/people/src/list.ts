import { photoURL } from "./reach";
import type { ContactCard } from "./contact";
import { shownCard } from "./join";
import type { Group, PeopleState, Person } from "./model";
import { givenName, initials, shownName, workLine } from "./names";
import { searchIndex, type SearchIndex } from "./search";
import { cardSortKey, compareKeys, type SortKey } from "./sort";

/** A person ready for the screen. Made once and kept while the person does not change. */
export type PersonEntry = {
  id: string;
  person: Person;
  card: ContactCard;
  /** Null when the card says nothing to call the person by. */
  name: string | null;
  /** False when `name` is an address or a number, so a row does not repeat it. */
  hasName: boolean;
  initials: string | null;
  photo: string | null;
  work: string;
  sort: SortKey;
  search: SearchIndex;
};

const entries = new WeakMap<Person, { language: string; entry: PersonEntry }>();

/** `language` is the one names are sorted by. */
export function personEntry(person: Person, language: string): PersonEntry {
  const known = entries.get(person);
  if (known?.language === language) return known.entry;
  const card = shownCard(person);
  const entry: PersonEntry = {
    id: person.id,
    person,
    card,
    name: shownName(card),
    hasName: givenName(card) !== null,
    initials: initials(card),
    photo: photoURL(card),
    work: givenName(card) ? workLine(card) : "",
    sort: cardSortKey(card, language),
    search: searchIndex(card),
  };
  entries.set(person, { language, entry });
  return entry;
}

export const personEntries = (people: readonly Person[], language: string): PersonEntry[] =>
  people.map(person => personEntry(person, language)).sort(compareKeys);

export type LetterSection = { letter: string; entries: PersonEntry[] };

/** Sorted entries under their letters. */
export function letterSections(sorted: readonly PersonEntry[]): LetterSection[] {
  const sections: LetterSection[] = [];
  for (const entry of sorted) {
    const last = sections[sections.length - 1];
    if (last?.letter === entry.sort.letter) last.entries.push(entry);
    else sections.push({ letter: entry.sort.letter, entries: [entry] });
  }
  return sections;
}

/** Which people the list shows. `pairs` is the page of possible duplicates. */
export type PeopleView =
  | { kind: "all" | "favourites" | "pairs" }
  | { kind: "group" | "book"; id: string };

export function groupMembers(group: Group, people: readonly Person[]): Person[] {
  const members = new Set((group.card.members ?? []).map(uid => uid.toLowerCase()));
  // A uid is unique in its own book only.
  return people.filter(person => person.cards.some(stored => stored.bookID === group.bookID && members.has(stored.card.uid.toLowerCase())));
}

export function peopleIn(view: PeopleView, state: Pick<PeopleState, "people" | "groups">): readonly Person[] {
  if (view.kind === "favourites") return state.people.filter(person => person.favourite);
  if (view.kind === "book") return state.people.filter(person => person.cards.some(stored => stored.bookID === view.id));
  if (view.kind === "group") {
    const group = state.groups.find(item => item.id === view.id);
    return group ? groupMembers(group, state.people) : [];
  }
  return state.people;
}
