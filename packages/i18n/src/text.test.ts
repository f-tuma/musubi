import assert from "node:assert/strict";
import { test } from "node:test";
import { area } from "./area";
import { settings } from "./areas/settings";
import { addTranslations, textFor } from "./text";

type Texts = {
  title: {};
  "group.hello": { name: number | string };
  events: { count: number };
  total: { count: number };
};

const sample = area<Texts>("sample", {
  title: "Title",
  group: { hello: "Hello {{name}}" },
  events_one: "{{count}} event",
  events_other: "{{count}} events",
  total: "{{count, number}} in total",
});
addTranslations("cs", {
  sample: {
    group: { hello: "{{name}}, ahoj" },
    events_one: "{{count}} událost",
    events_few: "{{count}} události",
    events_many: "{{count}} události",
    events_other: "{{count}} událostí",
    total: "Celkem {{count, number}}",
  },
});

test("fills values and keeps their text as it is", () => {
  const t = textFor("en", sample);
  assert.equal(t("group.hello", { name: "$& {{name}}" }), "Hello $& {{name}}");
  assert.equal(t("common.cancel"), "Cancel");
});

test("chooses the plural form of the language", () => {
  const en = textFor("en", sample);
  const cs = textFor("cs", sample);
  assert.deepEqual([0, 1, 2].map((count) => en("events", { count })), ["0 events", "1 event", "2 events"]);
  assert.deepEqual(
    [1, 3, 5, 1.5].map((count) => cs("events", { count })),
    ["1 událost", "3 události", "5 událostí", "1.5 události"],
  );
  assert.equal(cs("total", { count: 12_000 }), "Celkem 12\u00a0000");
});

test("shows the source text where a translation is missing", () => {
  assert.equal(textFor("cs", sample)("title"), "Title");
});

test("gives a hook the same function every time", () => {
  assert.equal(textFor("en", sample), textFor("en", sample));
  assert.notEqual(textFor("en", sample), textFor("cs", sample));
});

test("a wrong key or a missing value does not compile, and throws", () => {
  const t = textFor("en", settings);
  // @ts-expect-error There is no such key.
  assert.throws(() => t("window.nothing"), /There is no text "settings: window.nothing"/);
  // @ts-expect-error The value is missing.
  assert.throws(() => textFor("en", sample)("group.hello"), /needs the value "name"/);
  // @ts-expect-error The value has another name.
  assert.throws(() => textFor("en", sample)("group.hello", { nome: "Aki" }), /needs the value "name"/);
});
