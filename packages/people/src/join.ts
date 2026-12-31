import type { Address, Anniversary, ContactCard } from "./contact";
import type { AddressBook, Person, StoredCard } from "./model";
import { givenName } from "./names";
import { addressLine, birthday, emailKey, phoneKey } from "./reach";
import { plainText } from "./sort";

/** One of each, in the order of the cards. `keyOf` says which two are the same. */
function each<Item>(cards: readonly ContactCard[], itemsOf: (card: ContactCard) => readonly Item[] | undefined, keyOf: (item: Item) => string) {
  const items = new Map<string, Item>();
  for (const item of cards.flatMap(card => itemsOf(card) ?? [])) {
    const key = keyOf(item);
    if (!items.has(key)) items.set(key, item);
  }
  return [...items.values()];
}

export const sameText = (text: string) => plainText(text).replace(/\s+/g, " ").trim();
export const phoneIdentity = (number: string) => phoneKey(number) ?? number.replace(/\s/g, "");
export const addressIdentity = (address: Address) => sameText(addressLine(address));

const birth = (card: ContactCard) => card.anniversaries?.find(item => item.kind === "birth");

/** The card the screens show for a person: the one card, or everything the joined ones say, each thing once. */
export function shownCard(person: Person): ContactCard {
  const [first, ...others] = person.cards;
  if (others.length === 0) return first.card;
  const cards = person.cards.map(stored => stored.card);
  const chosen = (id: string | undefined) => person.cards.find(stored => stored.id === id)?.card;
  const named = [chosen(person.chosen?.name), ...cards].find(card => card && givenName(card));
  const born = [chosen(person.chosen?.birthday), ...cards].find(card => card && birthday(card));
  const anniversaries: Anniversary[] = [
    ...(born ? [birth(born)!] : []),
    ...each(cards, card => card.anniversaries?.filter(item => item.kind !== "birth"), item => item.kind),
  ];
  return {
    uid: first.card.uid,
    kind: first.card.kind,
    ...(named?.name && { name: named.name }),
    nicknames: each(cards, card => card.nicknames, sameText),
    organizations: each(cards, card => card.organizations, item => sameText([item.name, ...(item.units ?? [])].join(" "))),
    titles: each(cards, card => card.titles, sameText),
    emails: each(cards, card => card.emails, item => emailKey(item.address)),
    phones: each(cards, card => card.phones, item => phoneIdentity(item.number)),
    addresses: each(cards, card => card.addresses, addressIdentity),
    onlineServices: each(cards, card => card.onlineServices, item => item.uri),
    links: each(cards, card => card.links, item => item.uri),
    notes: each(cards, card => card.notes, sameText),
    anniversaries,
    photos: cards.flatMap(card => card.photos ?? []),
  };
}

/** The cards a person has to choose between, or none where they agree or only one says something. */
export function nameChoices(cards: readonly StoredCard[]): StoredCard[] {
  return different(cards, card => givenName(card) && sameText(givenName(card)!) + givenName(card));
}

export function birthdayChoices(cards: readonly StoredCard[]): StoredCard[] {
  return different(cards, card => {
    const date = birthday(card);
    return date && `${date.year ?? ""}-${date.month}-${date.day}`;
  });
}

function different(cards: readonly StoredCard[], keyOf: (card: ContactCard) => string | null) {
  const byKey = new Map<string, StoredCard>();
  for (const stored of cards) {
    const key = keyOf(stored.card);
    if (key && !byKey.has(key)) byKey.set(key, stored);
  }
  return byKey.size > 1 ? [...byKey.values()] : [];
}

export type Pair = { id: string; people: [Person, Person]; /** What both have, as compared. */ phones: string[]; emails: string[] };

export const pairKey = (a: string, b: string) => (a < b ? `${a} ${b}` : `${b} ${a}`);

/**
 * People who may be one: they share a number or an address. A number three or
 * more people have belongs to a company or a home, so there it takes the same
 * name too. Nothing here joins them, it only asks.
 */
export function possiblePairs(people: readonly Person[], keptApart: readonly (readonly [string, string])[]): Pair[] {
  const apart = new Set(keptApart.map(([a, b]) => pairKey(a, b)));
  const holders = new Map<string, Person[]>();
  const nameOf = new Map<Person, string>();
  for (const person of people) {
    const keys = new Set<string>();
    for (const { card } of person.cards) {
      for (const phone of card.phones ?? []) {
        const key = phoneKey(phone.number);
        if (key) keys.add(`phone ${key}`);
      }
      for (const email of card.emails ?? []) if (email.address.trim()) keys.add(`email ${emailKey(email.address)}`);
    }
    for (const key of keys) holders.set(key, [...(holders.get(key) ?? []), person]);
    nameOf.set(person, sameText(givenName(shownCard(person)) ?? ""));
  }

  const pairs = new Map<string, Pair>();
  for (const [key, shared] of holders) {
    const [kind, value] = key.split(" ") as ["phone" | "email", string];
    const groups = shared.length < 3 ? [shared] : sameNamed(shared, nameOf);
    for (const group of groups) {
      for (const [index, a] of group.entries()) {
        for (const b of group.slice(index + 1)) {
          if (a.cards[0].card.kind !== b.cards[0].card.kind) continue;
          if (a.cards.some(one => b.cards.some(other => apart.has(pairKey(one.id, other.id))))) continue;
          const id = pairKey(a.id, b.id);
          const pair = pairs.get(id) ?? { id, people: [a, b], phones: [], emails: [] };
          pair[kind === "phone" ? "phones" : "emails"].push(value);
          pairs.set(id, pair);
        }
      }
    }
  }
  return [...pairs.values()];
}

function sameNamed(people: readonly Person[], nameOf: ReadonlyMap<Person, string>): Person[][] {
  const groups = new Map<string, Person[]>();
  for (const person of people) {
    const name = nameOf.get(person);
    if (name) groups.set(name, [...(groups.get(name) ?? []), person]);
  }
  return [...groups.values()];
}

/** The person two become. The cards stay as they are in their books. */
export function joined(a: Person, b: Person, chosen: Person["chosen"] = {}): Person {
  return {
    id: a.id,
    cards: [...a.cards, ...b.cards] as Person["cards"],
    chosen,
    ...((a.favourite || b.favourite) && { favourite: true }),
  };
}

/** The books a person is saved in, each once, in the order of the books. */
export const booksOf = (person: Person, books: readonly AddressBook[]) =>
  books.filter(book => person.cards.some(stored => stored.bookID === book.id));
