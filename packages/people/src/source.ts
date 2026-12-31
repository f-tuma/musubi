import type { CardPatch } from "./contact";
import type { PeopleState, Person } from "./model";

export type NewMeeting = {
  title: string;
  start: number;
  end: number;
  calendarID: string;
  /** Who gets the invitation. Null where the calendar sends none or the person has no address. */
  guestEmail: string | null;
};

/**
 * Everything the screens of People ask for. Today `demo.ts` answers it from
 * memory; README.md says which calls of the API will.
 *
 * A change shows at once: each method changes what `read` returns before it
 * returns itself, and a refusal comes later as `refused` on the card.
 */
export type PeopleSource = {
  subscribe(listener: () => void): () => void;
  /** The same object until something changes. */
  read(): PeopleState;
  /** One card in each book, joined. Returns the id of the new person. */
  create(card: CardPatch, bookIDs: readonly string[]): string;
  change(patches: readonly { cardID: string; patch: CardPatch }[]): void;
  /** Deletes the cards in the books that can be written to. Returns the way back. */
  remove(personID: string): () => void;
  /** Returns the way back. */
  join(a: string, b: string, chosen: Person["chosen"]): () => void;
  /** Each card is a person of its own again. */
  separate(personID: string): void;
  /** Two different people, not to be asked about again. Returns the way back. */
  keepApart(a: string, b: string): () => void;
  setFavourite(personID: string, favourite: boolean): void;
  /** Sends a refused change once more. */
  tryAgain(personID: string): void;
  /** Goes back to what the account has. */
  giveUp(personID: string): void;
  plan(meeting: NewMeeting): void;
};
