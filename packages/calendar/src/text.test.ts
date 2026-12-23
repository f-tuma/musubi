import assert from "node:assert/strict";
import { counted, mayBeSaved } from "./text";

assert.deepEqual([0, 1, 2].map((count) => counted(count, "member")), ["0 members", "1 member", "2 members"]);
assert.deepEqual([1, 3].map((count) => counted(count, "person", "people")), ["1 person", "3 people"]);
assert.deepEqual([[0, 2], [1, 1], [1, 2], [2, 2]].map(([asked, count]) => mayBeSaved(asked, count)), [
  "", " The server may already have it.", " The server may already have 1 of them.", " The server may already have them.",
]);
