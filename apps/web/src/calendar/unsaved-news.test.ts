import { expect, it } from "vitest";
import { unsavedTitles } from "./unsaved-news";

it.each([
  [["A"], "Not saved yet: “A”."],
  [["A", "B", "C"], "Not saved yet: “A”, “B” and “C”."],
  [["A", "B", "C", "D", "E"], "Not saved yet: “A”, “B”, “C” and 2 more."],
])("names what is not saved: %j", (titles, text) => {
  expect(unsavedTitles(titles)).toBe(text);
});
