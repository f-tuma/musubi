import type { Address, CardPatch, ContactCard, Name, NameComponent, PartialDate } from "./contact";
import type { Person, StoredCard } from "./model";
import { nameParts, workLine } from "./names";
import { isEmail, addressLine, birthday, emailKey, kindMembers, reachKind, type ReachKind } from "./reach";
import { phoneIdentity, sameText, shownCard } from "./join";

export type ReachType = "phone" | "email" | "address";

/** One line of the form. `was` is the text it stood for in the card; a new line has none. */
export type ReachEntry = { key: string; type: ReachType; kind: ReachKind; text: string; was?: string };

/** What the form holds. */
export type PersonForm = {
  given: string;
  surname: string;
  /** "Studio Pravda, producer": company, then role. */
  work: string;
  reach: ReachEntry[];
  birthday: PartialDate | null;
  note: string;
};

export const emptyForm = (): PersonForm => ({ given: "", surname: "", work: "", reach: [], birthday: null, note: "" });

/** What a new person starts with: a name, one number and one address. The whole name is written into `given`. */
export const blankForm = (): PersonForm => ({
  ...emptyForm(),
  reach: [{ key: "phone-new", type: "phone", kind: "mobile", text: "" }, { key: "email-new", type: "email", kind: "other", text: "" }],
});

export function formOf(person: Person): PersonForm {
  const card = shownCard(person), { given, surname } = nameParts(card.name);
  const entry = (type: ReachType, text: string, item: Parameters<typeof reachKind>[0], index: number): ReachEntry =>
    ({ key: `${type}-${index}`, type, kind: reachKind(item), text, was: text });
  return {
    given,
    surname,
    work: workLine(card),
    reach: [
      ...(card.phones ?? []).map((item, index) => entry("phone", item.number, item, index)),
      ...(card.emails ?? []).map((item, index) => entry("email", item.address, item, index)),
      ...(card.addresses ?? []).map((item, index) => entry("address", addressLine(item), item, index)),
    ],
    birthday: birthday(card),
    note: card.notes?.[0] ?? "",
  };
}

/** "Lucie Hrubá" typed into one field. */
export function namedForm(form: PersonForm, name: string): PersonForm {
  return { ...form, ...nameParts({ full: name }) };
}

/** Whether there is anything to save: a name, a company or a way to reach the person. */
export const isWorthSaving = (form: PersonForm) =>
  Boolean(form.given.trim() || form.surname.trim() || form.work.trim() || form.reach.some(entry => entry.text.trim()));

function newName(old: Name | undefined, given: string, surname: string): Name | null {
  const others = (old?.components ?? []).filter(part => !["given", "given2", "surname", "surname2"].includes(part.kind));
  const before = others.filter(part => part.kind === "title"), after = others.filter(part => part.kind !== "title");
  const components: NameComponent[] = [
    ...before,
    ...(given ? [{ kind: "given" as const, value: given }] : []),
    ...(surname ? [{ kind: "surname" as const, value: surname }] : []),
    ...after,
  ];
  if (!given && !surname) return null;
  return { components, full: components.map(part => part.value).join(" ") };
}

/** "s.r.o." and its like end a company's name, they are not a role. */
const LEGAL_FORM = /^(?:(?:\p{L}{1,4}\.\s?)+|inc|ltd|llc|gmbh|ag|sa|se|plc)\.?$/iu;

/** One line back into a company and a role. */
export function workParts(line: string, card: ContactCard): { company?: string; role?: string } {
  const text = line.trim(), company = card.organizations?.[0]?.name?.trim(), role = card.titles?.[0]?.trim();
  if (!text) return {};
  if (company && text === company) return { company };
  if (company && text.startsWith(`${company},`)) return { company, role: text.slice(company.length + 1).trim() || undefined };
  if (role && text === role && !company) return { role };
  if (role && text.endsWith(`, ${role}`)) return { company: text.slice(0, -role.length - 2).trim(), role };
  const comma = text.lastIndexOf(",");
  const tail = comma < 0 ? "" : text.slice(comma + 1).trim();
  return !tail || LEGAL_FORM.test(tail) ? { company: text.replace(/,$/, "") } : { company: text.slice(0, comma).trim(), role: tail };
}

const POSTCODE_FIRST = /^([\d][\d -]*\d)\s+(\p{L}.*)$/u;

/**
 * One line back into an address. While it has as many parts as before, each goes
 * where it was, so the city stays the city. Otherwise the whole line is the
 * street: it reads the same, and no part is put where it does not belong.
 */
export function addressFrom(line: string, old: Address = {}): Address {
  const { full: _, street, locality, region, postcode, country, ...rest } = old;
  const pieces = line.split(",").map(piece => piece.trim()).filter(Boolean);
  const before = { street, locality: [postcode, locality].filter(Boolean).join(" ") || undefined, region, country };
  const count = (text: string) => text.split(/,|\n/).filter(piece => piece.trim()).length;
  const filled = Object.entries(before).filter((entry): entry is [keyof typeof before, string] => Boolean(entry[1]));
  if (filled.length < 2 || filled.reduce((sum, [, text]) => sum + count(text), 0) !== pieces.length) {
    return { ...rest, street: pieces.join(", ") };
  }
  const result: Address = { ...rest };
  for (const [part, text] of filled) result[part] = pieces.splice(0, count(text)).join(", ");
  if (postcode) {
    const split = POSTCODE_FIRST.exec(result.locality ?? "");
    if (split) Object.assign(result, { postcode: split[1], locality: split[2] });
  }
  return result;
}

/** What tells one item of a card from another. */
const IDENTITY = {
  phone: { member: "phones", same: phoneIdentity },
  email: { member: "emails", same: emailKey },
  address: { member: "addresses", same: sameText },
} as const;

const sameKind = (a: ReachKind, b: ReachKind) => JSON.stringify(a) === JSON.stringify(b);

function item(type: ReachType, text: string, old: object | undefined) {
  if (type === "phone") return { ...old, number: text };
  if (type === "email") return { ...old, address: text };
  return addressFrom(text, old);
}

function textOf(type: ReachType, value: object): string {
  const read = value as { number: string } & { address: string } & Address;
  return type === "phone" ? read.number : type === "email" ? read.address : addressLine(read);
}

/**
 * What a form changes in one card, as musubi-sync takes it: only the members that
 * differ, each whole. What the form does not show stays, because an item that did
 * not change is put back as it was. For joined cards the same change goes to each
 * of them: a number added or changed is then in all, a removed one in none.
 */
export function cardPatch(before: PersonForm, after: PersonForm, card: ContactCard): CardPatch {
  const patch: CardPatch = {};
  if (before.given.trim() !== after.given.trim() || before.surname.trim() !== after.surname.trim()) {
    patch.name = newName(card.name, after.given.trim(), after.surname.trim());
  }
  if (before.work.trim() !== after.work.trim()) {
    const { company, role } = workParts(after.work, card);
    const [organization, ...others] = card.organizations ?? [];
    if (company !== organization?.name) {
      const kept = company ? [{ ...organization, name: company }, ...others] : others;
      patch.organizations = kept.length ? kept : null;
    }
    if (role !== card.titles?.[0]) {
      const kept = [...(role ? [role] : []), ...(card.titles ?? []).slice(1)];
      patch.titles = kept.length ? kept : null;
    }
  }
  for (const type of ["phone", "email", "address"] as const) {
    const { member, same } = IDENTITY[type];
    const old = before.reach.filter(entry => entry.type === type), now = after.reach.filter(entry => entry.type === type && entry.text.trim());
    const items: object[] = [...(card[member] ?? [])];
    let changed = false;
    const find = (text: string) => items.findIndex(value => same(textOf(type, value)) === same(text));
    for (const entry of old) {
      if (now.some(kept => kept.key === entry.key)) continue;
      const at = find(entry.text);
      if (at >= 0) items.splice(at, 1);
      changed ||= at >= 0;
    }
    for (const entry of now) {
      const was = old.find(kept => kept.key === entry.key), text = entry.text.trim();
      if (was && was.text === text && sameKind(was.kind, entry.kind)) continue;
      const at = find(was?.text ?? text), value = at >= 0 ? items[at] : undefined;
      const { label: _label, contexts: _contexts, features: _features, ...plain } = { ...value } as Record<string, unknown>;
      const kindChanged = !value || !was || !sameKind(was.kind, entry.kind);
      // An address has no label in the model, so one of its own words cannot be written there.
      const kind = kindMembers(type === "address" && typeof entry.kind === "object" ? "other" : entry.kind);
      const next = item(type, text, kindChanged ? { ...plain, ...kind } : value);
      if (at >= 0) items[at] = next;
      else items.push(next);
      changed = true;
    }
    if (changed) (patch as Record<string, unknown>)[member] = items.length ? items : null;
  }
  if (JSON.stringify(before.birthday) !== JSON.stringify(after.birthday)) {
    const others = (card.anniversaries ?? []).filter(value => value.kind !== "birth");
    const kept = [...(after.birthday ? [{ kind: "birth" as const, date: after.birthday }] : []), ...others];
    patch.anniversaries = kept.length ? kept : null;
  }
  if (before.note.trim() !== after.note.trim()) {
    const kept = [...(after.note.trim() ? [after.note.trim()] : []), ...(card.notes ?? []).slice(1)];
    patch.notes = kept.length ? kept : null;
  }
  return patch;
}

/** The members a new card starts with. */
export const newCard = (form: PersonForm): CardPatch => cardPatch(emptyForm(), form, { uid: "", kind: "individual" });

export function patched(card: ContactCard, patch: CardPatch): ContactCard {
  const next: Record<string, unknown> = { ...card };
  for (const [member, value] of Object.entries(patch)) {
    if (value === null) delete next[member];
    else next[member] = value;
  }
  return next as ContactCard;
}

/** The cards of a person a change can be written to. */
export const writableCards = (person: Person, books: readonly { id: string; canWrite: boolean }[]): StoredCard[] =>
  person.cards.filter(stored => books.some(book => book.id === stored.bookID && book.canWrite));


export type FormProblem = "email" | "birthday";

/** What stops a form from being saved, by the line it is on. */
export function formProblems(form: PersonForm): Map<string, FormProblem> {
  const problems = new Map<string, FormProblem>();
  for (const entry of form.reach) {
    // What an account already holds is not ours to refuse.
    if (entry.type === "email" && entry.text.trim() && entry.text !== entry.was && !isEmail(entry.text)) problems.set(entry.key, "email");
  }
  if (form.birthday && !isRealDate(form.birthday)) problems.set("birthday", "birthday");
  return problems;
}

/** A day that exists. Without a year, 29 February does. */
export function isRealDate({ year, month, day }: PartialDate): boolean {
  if (!month || !day || month > 12 || day < 1) return false;
  const at = new Date(Date.UTC(2000, 0, 1));
  at.setUTCFullYear(year ?? 2000, month - 1, day);
  return at.getUTCMonth() === month - 1 && at.getUTCDate() === day;
}
