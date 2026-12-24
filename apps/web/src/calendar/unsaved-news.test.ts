import { expect, it } from "vitest";
import { unsavedTitles } from "./unsaved-news";

it.each([
  [["A"], "Not saved yet: “A”."],
  [["A", "B", "C"], "Not saved yet: “A”, “B” and “C”."],
  [["A", "B", "C", "D", "E"], "Not saved yet: “A”, “B”, “C” and 2 more."],
])("names what is not saved: %j", (titles, text) => {
  expect(unsavedTitles(titles.map((title) => ({ maybeSaved: false, title })))).toBe(text);
});

it("does not say that a change is not saved when it may be", () => {
  const maybe = { maybeSaved: true, title: "B" };
  expect(unsavedTitles([maybe])).toBe("Not confirmed: “B”.");
  expect(unsavedTitles([maybe, { maybeSaved: false, title: "A" }])).toBe("Not saved yet: “A”. Not confirmed: “B”.");
});
