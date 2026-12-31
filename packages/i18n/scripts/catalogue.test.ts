import assert from "node:assert/strict";
import { test } from "node:test";
import { problems } from "./catalogue";

const source = { hello: "Hello {{name}}", events_one: "{{count}} event", events_other: "{{count}} events" };
const cs = {
  hello: "Ahoj, {{name}}",
  events_one: "Událost",
  events_few: "{{count}} události",
  events_many: "{{count}} události",
  events_other: "{{count}} událostí",
};

test("accepts a whole translation", () => {
  assert.deepEqual(problems("en", "sample", source, source), []);
  assert.deepEqual(problems("cs", "sample", cs, source), []);
});

test("names what a translation lost or made up", () => {
  const { events_few: _few, ...rest } = cs;
  assert.deepEqual(problems("cs", "sample", { ...rest, hello: "Ahoj, {{jmeno}}", extra: "Navíc" }, source), [
    "cs/sample.json: events_few is missing",
    "cs/sample.json: hello uses {{jmeno}}, which the source text does not have",
    "cs/sample.json: hello lost {{name}}",
    "cs/sample.json: extra is not in en/sample.json",
  ]);
  assert.deepEqual(problems("cs", "sample", { ...rest, events_few: "{{count}} události" }, { ...source, title: "Title" }).at(-1), "cs/sample.json: title is missing");
  assert.deepEqual(problems("en", "sample", { a: " ", b: "{{ x }}" }, { a: "A", b: "B" }), [
    "en/sample.json: a is empty",
    "en/sample.json: b has a value that is not {{name}} or {{name, number}}",
  ]);
});
