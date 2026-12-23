import assert from "node:assert/strict";
import { counted } from "./text";

assert.deepEqual([0, 1, 2].map((count) => counted(count, "member")), ["0 members", "1 member", "2 members"]);
assert.deepEqual([1, 3].map((count) => counted(count, "person", "people")), ["1 person", "3 people"]);
