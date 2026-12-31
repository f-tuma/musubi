import assert from "node:assert/strict";
import test from "node:test";
import type { ContactCard } from "./contact";
import { demoState, memorySource } from "./demo";
import { birthdayChoices, nameChoices, possiblePairs, shownCard } from "./join";
import { givenName } from "./names";
import type { Person } from "./model";

const person = (id: string, card: Partial<ContactCard>): Person => ({ id, cards: [{ id, bookID: "icloud", card: { uid: id, kind: "individual", ...card } }] });
const pairIDs = (people: Person[], apart: [string, string][] = []) => possiblePairs(people, apart).map(pair => pair.people.map(one => one.id).join("+"));
const find = (people: readonly Person[], id: string) => people.find(one => one.id === id)!;

test("the same number or address makes a pair, however it is written", () => {
  assert.deepEqual(pairIDs(demoState.people), ["icloud-tomas+google-tdvorak", "icloud-simek+google-simek"]);
  const [dvorak] = possiblePairs(demoState.people, []);
  assert.deepEqual(dvorak!.phones, ["602000456"]);
  assert.deepEqual(pairIDs([person("a", { phones: [{ number: "112" }] }), person("b", { phones: [{ number: "112" }] })]), [], "an emergency number is nobody's");
});

test("a number of a whole company pairs only people of the same name", () => {
  const phones = [{ number: "+420 222 000 100" }];
  const people = ["Jan Bílý", "Petr Bílý", "Jan Bílý", "Eva Malá"].map((full, index) => person(`${index}`, { name: { full }, phones }));
  assert.deepEqual(pairIDs(people), ["0+2"]);
});

test("two different people are not asked about again, and the answer can be taken back", () => {
  const source = memorySource(demoState);
  const undo = source.keepApart("icloud-tomas", "google-tdvorak");
  assert.deepEqual(pairIDs(source.read().people, source.read().keptApart), ["icloud-simek+google-simek"]);
  undo();
  assert.equal(possiblePairs(source.read().people, source.read().keptApart).length, 2);
});

test("a join shows everything once, with the chosen name, and leaves both cards as they were", () => {
  const source = memorySource(demoState);
  const [a, b] = [find(demoState.people, "icloud-tomas"), find(demoState.people, "google-tdvorak")];
  assert.deepEqual(nameChoices([...a.cards, ...b.cards]).map(stored => givenName(stored.card)), ["Tomáš Dvořák", "T. Dvořák"]);
  assert.deepEqual(birthdayChoices([...a.cards, ...b.cards]), []);

  const undo = source.join(a.id, b.id, { name: "google-tdvorak" });
  const joined = find(source.read().people, a.id), card = shownCard(joined);
  assert.equal(givenName(card), "T. Dvořák");
  assert.deepEqual(card.phones!.map(phone => phone.number), ["+420 602 000 456"]);
  assert.deepEqual(card.emails!.map(email => email.address), ["tomas@example.cz", "dvorak@example.com"]);
  assert.deepEqual(card.anniversaries, [{ kind: "birth", date: { month: 5, day: 12 } }]);
  assert.deepEqual(joined.cards.map(stored => stored.card), [a.cards[0].card, b.cards[0].card]);
  assert.equal(source.read().people.length, demoState.people.length - 1);

  undo();
  assert.deepEqual(source.read().people, demoState.people);
});

test("a join can be undone later too, after a change of both cards", () => {
  const source = memorySource(demoState);
  source.join("icloud-tomas", "google-tdvorak", {});
  source.change([{ cardID: "icloud-tomas", patch: { notes: ["Volá ráno."] } }, { cardID: "google-tdvorak", patch: { notes: ["Volá ráno."] } }]);
  source.separate("icloud-tomas");
  const people = source.read().people;
  assert.deepEqual(find(people, "google-tdvorak").cards[0].card.notes, ["Volá ráno."]);
  assert.equal(givenName(shownCard(find(people, "icloud-tomas"))), "Tomáš Dvořák");
});
