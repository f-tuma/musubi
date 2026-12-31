import type { BlockEvent, EventFacts, Span } from "@musubi/calendar/view";
import type { ContactCard, ContactGroupCard } from "./contact";

/** One place cards are saved in: an address book of an account, or Musubi's own. */
export type AddressBook = {
  id: string;
  /** As shown: "iCloud", or what tells two books of one provider apart. */
  name: string;
  /** False for a book the account may only read. */
  canWrite: boolean;
  /** The account has to sign in again. Its cards are shown as last read. */
  needsSignIn?: boolean;
};

/** A member the screens can change, as a person would name it. */
export type CardField = "name" | "work" | "phone" | "email" | "address" | "birthday" | "note";

/** One card in one book. `id` is the entity of musubi-sync, not the `uid` inside the card. */
export type StoredCard = {
  id: string;
  bookID: string;
  card: ContactCard;
  /** What the account did not take of the last change. The card already holds the change. */
  refused?: CardField[];
};

/**
 * A person: one card, or more that somebody joined. Joining changes no card, so
 * it can always be undone. Where joined cards disagree, `chosen` names the card
 * that is right.
 */
export type Person = {
  id: string;
  cards: [StoredCard, ...StoredCard[]];
  chosen?: { name?: string; birthday?: string };
  /** Kept in Musubi only: the providers do it each their own way. */
  favourite?: boolean;
};

/** Read-only: musubi-sync cannot write groups. */
export type Group = { id: string; bookID: string; card: ContactGroupCard };

export type Guest = {
  email: string;
  answer: "accepted" | "maybe" | "declined" | "unanswered";
  isOrganizer?: boolean;
};

/** An event of the calendar with what People reads of it. */
export type Meeting = BlockEvent & {
  id: string;
  title: string;
  /** Everybody but the viewer. */
  guests: Guest[];
  /** The viewer's own answer. */
  answer?: EventFacts["answer"];
};

/** A calendar a meeting can be planned in, and how its blocks look. */
export type PlanCalendar = {
  id: string;
  name: string;
  account: string;
  color: string;
  shape: "circle" | "flower" | "sun" | "triangle" | "square" | "diamond";
  canWrite: boolean;
  /** Whether guests of its events get an invitation. */
  sendsInvitations: boolean;
  takesMyTime: boolean;
};

export type PeopleState = {
  /** `false` until the first answer. What is stored on the device counts as one. */
  isLoaded: boolean;
  books: AddressBook[];
  people: Person[];
  groups: Group[];
  /** Pairs of card ids somebody said are two different people. */
  keptApart: [string, string][];
  calendars: PlanCalendar[];
  meetings: Meeting[];
  /** Where every calendar that takes the viewer's time is loaded. Time outside is never called free. */
  meetingsKnown: Span[];
  /** Since when the device is offline, and how many changes wait. */
  offline?: { since: number; waiting: number };
};
