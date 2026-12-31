import { patched } from "./edit";
import type { CardPatch, ContactCard } from "./contact";
import { joined, pairKey } from "./join";
import type { CardField, PeopleState, Person, StoredCard } from "./model";
import type { PeopleSource } from "./source";

const FIELD_OF: Record<keyof CardPatch, CardField> = {
  name: "name", organizations: "work", titles: "work", emails: "email", phones: "phone",
  addresses: "address", notes: "note", anniversaries: "birthday",
};

/**
 * People kept in memory, for stories, tests and the screens until the API
 * answers. Nothing is read from anywhere or sent. `refuses` are books that take
 * no change of these fields, until somebody tries again.
 */
export function memorySource(initial: PeopleState, refuses: Record<string, readonly CardField[]> = {}): PeopleSource {
  let state = initial;
  let made = 0;
  const listeners = new Set<() => void>();
  /** What the accounts have where they refused a change. */
  const kept = new Map<string, ContactCard>();
  let refusing = refuses;

  const set = (next: Partial<PeopleState>) => {
    state = { ...state, ...next };
    for (const listener of listeners) listener();
  };
  /** Runs a change and returns the way back, for the parts it touches. */
  const undoable = (change: () => void) => {
    const { people, keptApart } = state;
    change();
    return () => set({ people, keptApart });
  };
  const updatePeople = (update: (person: Person) => Person) => {
    set({ people: state.people.map(update) });
  };
  const updateCards = (person: Person, update: (stored: StoredCard) => StoredCard): Person =>
    ({ ...person, cards: person.cards.map(update) as Person["cards"] });

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    read: () => state,
    create(card, bookIDs) {
      const cards = bookIDs.map((bookID): StoredCard => {
        const id = `new-${(made += 1)}`;
        return { id, bookID, card: patched({ uid: id, kind: "individual" }, card) };
      });
      const [first, ...others] = cards;
      if (!first) throw new Error("A new person needs a book to be saved in.");
      set({ people: [...state.people, { id: first.id, cards: [first, ...others] }] });
      return first.id;
    },
    change(patches) {
      updatePeople(person => {
        const changes = patches.filter(({ cardID }) => person.cards.some(stored => stored.id === cardID));
        if (changes.length === 0) return person;
        return updateCards(person, stored => {
          const patch = changes.find(change => change.cardID === stored.id)?.patch;
          if (!patch) return stored;
          const fields = new Set((Object.keys(patch) as (keyof CardPatch)[]).map(member => FIELD_OF[member]));
          const refused = [...fields].filter(field => refusing[stored.bookID]?.includes(field));
          if (refused.length > 0 && !kept.has(stored.id)) kept.set(stored.id, stored.card);
          return { ...stored, card: patched(stored.card, patch), ...(refused.length > 0 && { refused }) };
        });
      });
    },
    remove(personID) {
      return undoable(() => {
        const canWrite = (stored: StoredCard) => state.books.some(book => book.id === stored.bookID && book.canWrite);
        set({
          people: state.people.flatMap(person => {
            if (person.id !== personID) return [person];
            const [first, ...others] = person.cards.filter(stored => !canWrite(stored));
            return first ? [{ ...person, id: first.id, cards: [first, ...others] as Person["cards"] }] : [];
          }),
        });
      });
    },
    join(a, b, chosen) {
      return undoable(() => {
        const [first, second] = [a, b].map(id => state.people.find(person => person.id === id));
        if (!first || !second || first === second) throw new Error("Two people are needed for a join.");
        set({ people: state.people.flatMap(person => (person === first ? [joined(first, second, chosen)] : person === second ? [] : [person])) });
      });
    },
    separate(personID) {
      set({
        people: state.people.flatMap(person =>
          person.id === personID
            ? person.cards.map((stored): Person => ({ id: stored.id, cards: [stored], ...(person.favourite && { favourite: true }) }))
            : [person]),
      });
    },
    keepApart(a, b) {
      return undoable(() => {
        const cardsOf = (id: string) => state.people.find(person => person.id === id)?.cards ?? [];
        const pairs = cardsOf(a).flatMap(one => cardsOf(b).map((other): [string, string] => [one.id, other.id]));
        const known = new Set(state.keptApart.map(([one, other]) => pairKey(one, other)));
        set({ keptApart: [...state.keptApart, ...pairs.filter(([one, other]) => !known.has(pairKey(one, other)))] });
      });
    },
    setFavourite(personID, favourite) {
      updatePeople(person => (person.id === personID ? { ...person, favourite } : person));
    },
    tryAgain(personID) {
      refusing = {};
      updatePeople(person => {
        if (person.id !== personID) return person;
        return updateCards(person, ({ refused: _, ...stored }) => {
          kept.delete(stored.id);
          return stored;
        });
      });
    },
    giveUp(personID) {
      updatePeople(person => {
        if (person.id !== personID) return person;
        return updateCards(person, ({ refused, ...stored }) => {
          const card = kept.get(stored.id);
          kept.delete(stored.id);
          return refused && card ? { ...stored, card } : stored;
        });
      });
    },
    plan(meeting) {
      set({
        meetings: [...state.meetings, {
          id: `new-${(made += 1)}`,
          title: meeting.title,
          start: new Date(meeting.start),
          end: new Date(meeting.end),
          isAllDay: false,
          isCanceled: false,
          calendars: [meeting.calendarID],
          originCalendarID: meeting.calendarID,
          guests: meeting.guestEmail ? [{ email: meeting.guestEmail, answer: "unanswered" }] : [],
        }],
      });
    },
  };
}
