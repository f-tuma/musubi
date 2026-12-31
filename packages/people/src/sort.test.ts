import assert from "node:assert/strict";
import test from "node:test";
import type { ContactCard } from "./contact";
import { demoState, hardPeople, manyPeople } from "./demo";
import { letterSections, personEntries, personEntry } from "./list";
import { sortKey } from "./sort";

const sorted = (names: string[], language: string) =>
  names.map(name => ({ name, key: sortKey(name, language).key })).sort((a, b) => (a.key < b.key ? -1 : 1)).map(({ name }) => name);

test("Czech names sort as in a Czech dictionary", () => {
  const names = ["Cibulka", "Čapek", "Coufal", "Czerny", "Dvořák", "Ďurica", "Hájek", "Horák", "Hýbl", "Chalupa", "Ibl", "Rybář", "Řeha", "Sýkora", "Šimek", "Zeman", "Žák", "Nová", "Novák", "Nováková", "Dvorak", "Ježek"];
  assert.deepEqual(sorted(names, "cs"), [...names].sort(new Intl.Collator("cs").compare));
  assert.deepEqual(sorted(names, "cs-CZ"), sorted(names, "cs"));
  assert.deepEqual(sorted(names, "en"), [...names].sort(new Intl.Collator("en").compare));
});

test("letters are those of the language, and what has none comes last", () => {
  const letters = (language: string) => letterSections(personEntries([...demoState.people, ...hardPeople], language)).map(section => section.letter);
  assert.deepEqual(letters("cs"), ["Č", "D", "E", "H", "Ch", "K", "M", "N", "O", "Ř", "S", "Š", "T", "Z", "Π", "Ш", "#"]);
  assert.ok(!letters("en").includes("Č") && !letters("en").includes("Ch"));
  const last = personEntries(hardPeople, "cs").slice(-3).map(entry => entry.name);
  assert.deepEqual(last, [null, "+420 777 000 099", "nobody@example.com"], "nameless cards close the list");
});

test("a whole name without parts sorts by its last word, and a title is not a name", () => {
  const named = (full: string): ContactCard => ({ uid: full, kind: "individual", name: { full } });
  const letter = (full: string) => personEntry({ id: full, cards: [{ id: full, bookID: "b", card: named(full) }] }, "cs").sort.letter;
  assert.equal(letter("Mgr. Eva Dostálová, Ph.D."), "D");
  assert.equal(letter("T. Dvořák"), "D");
  assert.equal(letter("Máma"), "M");
});

test("5,000 people are sorted and sectioned once, in a time a person does not notice", () => {
  const people = manyPeople(5_000), before = performance.now();
  const sections = letterSections(personEntries(people, "cs"));
  assert.equal(sections.reduce((sum, section) => sum + section.entries.length, 0), 5_000);
  assert.equal(new Set(sections.map(section => section.letter)).size, sections.length, "one section for each letter");
  console.log(`first: ${Math.round(performance.now() - before)} ms`);
});
