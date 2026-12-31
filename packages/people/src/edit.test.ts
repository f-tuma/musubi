import assert from "node:assert/strict";
import test from "node:test";
import type { ContactCard } from "./contact";
import { demoState, memorySource } from "./demo";
import { addressFrom, cardPatch, formOf, namedForm, emptyForm, newCard, workParts, type PersonForm } from "./edit";
import { shownCard } from "./join";
import type { Person } from "./model";
import { addressLine } from "./reach";

const jana = demoState.people.find(person => person.id === "icloud-jana")!;
const patchesOf = (person: Person, change: (form: PersonForm) => PersonForm) =>
  person.cards.map(stored => cardPatch(formOf(person), change(formOf(person)), stored.card));
const retyped = (form: PersonForm, text: string, next: string) =>
  ({ ...form, reach: form.reach.map(entry => (entry.text === text ? { ...entry, text: next } : entry)) });

test("an untouched form changes nothing", () => {
  for (const person of demoState.people) for (const patch of patchesOf(person, form => form)) assert.deepEqual(patch, {});
});

test("a changed number changes in both joined cards, each keeping how it writes the rest", () => {
  const [icloud, google] = patchesOf(jana, form => retyped(form, "+420 601 000 123", "+420 601 000 999"));
  assert.deepEqual(icloud, { phones: [{ number: "+420 601 000 999", features: ["cell"] }] });
  assert.deepEqual(google, icloud);
});

test("something added goes to both cards, something removed leaves both", () => {
  const added = patchesOf(jana, form => ({ ...form, reach: [...form.reach, { key: "new", type: "email", kind: "home", text: " nova@example.cz " }] }));
  assert.deepEqual(added.map(patch => patch.emails?.map(email => email.address)), [["nova@example.cz"], ["jana@example.cz", "nova@example.cz"]]);
  const removed = patchesOf(jana, form => ({ ...form, reach: form.reach.filter(entry => entry.type !== "phone") }));
  assert.deepEqual(removed, [{ phones: null }, { phones: null }]);
});

test("a new name keeps the title and what follows it", () => {
  const card: ContactCard = {
    uid: "a", kind: "individual",
    name: { full: "Dr. Eva Malá Ph.D.", components: [{ kind: "title", value: "Dr." }, { kind: "given", value: "Eva" }, { kind: "surname", value: "Malá" }, { kind: "credential", value: "Ph.D." }] },
  };
  const person: Person = { id: "a", cards: [{ id: "a", bookID: "icloud", card }] };
  const [patch] = patchesOf(person, form => ({ ...form, surname: "Velká" }));
  assert.equal(patch!.name?.full, "Dr. Eva Velká Ph.D.");
  assert.equal(patch!.name?.components?.length, 4);
});

test("one line of company and role comes apart where it was, and a legal form is no role", () => {
  const card: ContactCard = { uid: "a", kind: "individual", organizations: [{ name: "Novák, s.r.o.", units: ["Tisk"] }], titles: ["tiskař"] };
  assert.deepEqual(workParts("Novák, s.r.o., mistr", card), { company: "Novák, s.r.o.", role: "mistr" });
  assert.deepEqual(workParts("Novák a syn, tiskař", card), { company: "Novák a syn", role: "tiskař" });
  const empty: ContactCard = { uid: "b", kind: "individual" };
  assert.deepEqual(workParts("Novák, s.r.o.", empty), { company: "Novák, s.r.o." });
  assert.deepEqual(workParts("Studio Pravda, producer", empty), { company: "Studio Pravda", role: "producer" });
});

test("an address keeps its city while it has as many parts", () => {
  const old = { street: "Francouzská 24", postcode: "120 00", locality: "Praha 2", country: "Česko", contexts: ["private"], full: "old" };
  assert.equal(addressLine(old), "Francouzská 24, 120 00 Praha 2, Česko");
  assert.deepEqual(addressFrom("Moravská 3, 120 00 Praha 2, Česko", old), { street: "Moravská 3", postcode: "120 00", locality: "Praha 2", country: "Česko", contexts: ["private"] });
  assert.deepEqual(addressFrom("Moravská 3", old), { street: "Moravská 3", contexts: ["private"] });
});

test("a new person is saved in each chosen book, and one name field is enough", () => {
  const source = memorySource(demoState);
  const id = source.create(newCard(namedForm(emptyForm(), "Lucie Hrubá")), ["icloud", "google"]);
  const person = source.read().people.find(one => one.id === id)!;
  assert.deepEqual(person.cards.map(stored => stored.bookID), ["icloud", "google"]);
  assert.deepEqual(shownCard(person).name, { components: [{ kind: "given", value: "Lucie" }, { kind: "surname", value: "Hrubá" }], full: "Lucie Hrubá" });
});

test("a refused change says what the account lacks, and either goes through or goes back", () => {
  const change = [{ cardID: "google-jana", patch: { phones: [{ number: "+420 601 000 999" }] } }];
  const number = (source: ReturnType<typeof memorySource>) => source.read().people.find(one => one.id === jana.id)!.cards[1]!;
  const source = memorySource(demoState, { google: ["phone"] });
  source.change(change);
  assert.deepEqual(number(source).refused, ["phone"]);
  source.giveUp(jana.id);
  assert.equal(number(source).card.phones![0]!.number, "+420601000123");
  source.change(change);
  source.tryAgain(jana.id);
  assert.equal(number(source).refused, undefined);
  assert.equal(number(source).card.phones![0]!.number, "+420 601 000 999");
});
