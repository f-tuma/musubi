import assert from "node:assert/strict";
import { test } from "node:test";
import { retryDelay } from "./retry";

test("the pause grows from 2 s and stays within 5 min, however long it goes on", () => {
  assert.deepEqual([1, 2, 3, 8, 5_000].map(failures => retryDelay(failures, 0)), [2_000, 4_000, 8_000, 150_000, 150_000]);
  assert.deepEqual([1, 2, 3, 8, 5_000].map(failures => retryDelay(failures, 1)), [4_000, 8_000, 16_000, 300_000, 300_000]);
});
