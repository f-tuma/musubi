/**
 * A contact as musubi-sync sends it: the `canonical` document of an entity of
 * the kind `contact` or `contact_group`. Names and meaning are those of
 * `crates/musubi-model/src/contact.rs`; a member left out there is left out here.
 */

export type NameComponentKind =
  | "title"
  | "given"
  | "given2"
  | "surname"
  | "surname2"
  | "credential"
  | "generation";

export type NameComponent = { kind: NameComponentKind; value: string };

export type Name = {
  /** In display order. */
  components?: NameComponent[];
  /** The name as displayed. */
  full?: string;
};

export type Organization = { name?: string; units?: string[] };

/** 1 is the most preferred, 100 the least. */
type Preferred = { pref?: number };

export type EmailAddress = Preferred & {
  address: string;
  /** `work`, `private` and whatever else the source says. */
  contexts?: string[];
  label?: string;
};

export type Phone = Preferred & {
  number: string;
  /** `cell`, `fax`, `voice` and whatever else the source says. */
  features?: string[];
  contexts?: string[];
  label?: string;
};

export type Address = Preferred & {
  /** The whole address as one text, lines apart. */
  full?: string;
  street?: string;
  locality?: string;
  region?: string;
  postcode?: string;
  country?: string;
  contexts?: string[];
};

export type OnlineService = Preferred & { uri: string; service?: string };

export type Link = Preferred & { uri: string; label?: string };

/** Any part may be missing: a birthday without a year is common. */
export type PartialDate = { year?: number; month?: number; day?: number };

export type Anniversary = { kind: "birth" | "death" | "wedding"; date: PartialDate };

/** Never the bytes: an embedded photo says only that it exists. */
export type Photo = Preferred &
  ({ source: "uri"; uri: string } | { source: "embedded"; size: number; mediaType?: string });

export type ContactCard = {
  uid: string;
  kind: "individual" | "org" | "location";
  name?: Name;
  nicknames?: string[];
  organizations?: Organization[];
  titles?: string[];
  emails?: EmailAddress[];
  phones?: Phone[];
  addresses?: Address[];
  onlineServices?: OnlineService[];
  links?: Link[];
  notes?: string[];
  anniversaries?: Anniversary[];
  photos?: Photo[];
  updated?: string;
};

export type ContactGroupCard = {
  uid: string;
  name: string;
  /** The `uid` of each member, compared without regard to case. */
  members?: string[];
};

/** The members of a card that Musubi changes. A patch holds only the changed ones; `null` removes one. */
export type CardPatch = {
  [Member in
    | "name"
    | "organizations"
    | "titles"
    | "emails"
    | "phones"
    | "addresses"
    | "notes"
    | "anniversaries"]?: ContactCard[Member] | null;
};
