import assert from "node:assert/strict";
import test from "node:test";
import { demoState, hardPeople } from "./demo";
import { personEntries } from "./list";
import { searched } from "./search";

const everybody = personEntries([...demoState.people, ...hardPeople], "cs");
const found = (query: string) => searched(everybody, query).map(entry => entry.name);

test("a name is found without accents, by any of its words, in any order", () => {
  assert.deepEqual(found("jana"), ["Jana Dostálová", "Jana Nová"]);
  assert.deepEqual(found("nova jan"), ["Jana Nová"]);
  assert.deepEqual(found("REHA"), ["Karel Řeha"]);
  assert.deepEqual(found("шев"), ["Олена Шевченко"]);
  assert.deepEqual(found("太郎"), ["山田太郎"]);
});

test("the start of a word comes before its middle, and names before the rest", () => {
  const names = found("ma");
  assert.ok(names.indexOf("Klára Malá") < names.indexOf("Ema"));
  assert.ok(names.indexOf("Ema") < names.length && names.indexOf("Máma") < names.indexOf("Ema"));
  assert.equal(found("pravda")[0], "Jan Čermák", "by company, in the order of the list");
});

test("a number is found however it is written, an address by any part", () => {
  assert.deepEqual(found("601 000"), ["Jana Nová"]);
  assert.deepEqual(found("0601000123"), ["Jana Nová"]);
  assert.deepEqual(found("dvorak@example"), ["T. Dvořák"]);
  assert.deepEqual(found("jana@example.cz"), ["Jana Nová"]);
});

test("nothing is found for nothing", () => {
  assert.deepEqual(found("  "), []);
  assert.deepEqual(found("jana xyz"), []);
});
