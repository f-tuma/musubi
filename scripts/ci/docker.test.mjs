import assert from "node:assert/strict";
import test from "node:test";

import { cpuSets } from "./docker.mjs";

test("the jobs of a run share half of the machine and no CPU with each other", () => {
  assert.deepEqual(cpuSets("0-19\n", 3), ["0,6,12,18", "2,8,14", "4,10,16"]);
  assert.deepEqual(cpuSets("0-2,5,8-9", 3), ["0", "2", "8"]);
  assert.deepEqual(cpuSets("0-6", 3), ["0", "2", "4"]);
});

test("a machine without a CPU for every job is refused", () => {
  for (const online of ["0-4", "0", ""]) assert.throws(() => cpuSets(online, 3), /too few/);
});
