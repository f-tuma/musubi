import assert from "node:assert/strict";
import test from "node:test";
import { partsOf } from "./parts";

const built = ["calendar", "tasks"] as const;

test("an app shows what it has, the server offers and the person kept", () => {
  assert.deepEqual(partsOf(built, undefined, undefined), { offered: ["calendar", "tasks"], shown: ["calendar", "tasks"] });
  assert.deepEqual(partsOf(built, ["calendar", "tasks", "people"], ["tasks"]), { offered: ["calendar", "tasks"], shown: ["calendar"] });
  assert.deepEqual(partsOf(built, ["tasks"], undefined), { offered: ["tasks"], shown: ["tasks"] });
});

test("there is always something to show", () => {
  // People kept as the only part, in an app that has no People yet.
  assert.deepEqual(partsOf(built, undefined, ["calendar", "tasks"]).shown, ["calendar", "tasks"]);
  // The server stopped offering the part the person kept.
  assert.deepEqual(partsOf(built, ["tasks"], ["tasks"]).shown, ["tasks"]);
  assert.deepEqual(partsOf(built, ["people"], undefined).offered, ["calendar", "tasks"]);
});
