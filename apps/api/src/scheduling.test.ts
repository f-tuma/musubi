import assert from "node:assert/strict";
import type { Server } from "node:http";
import { StructuredLogger } from "@musubi/config/logger";
import { nonOverlapping, unlessStopping } from "./scheduling";
import { finishWorkOnStop, handleStopSignal } from "./shutdown";

async function main() {
  let releaseFirst!: () => void;
  const firstRun = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let calls = 0;
  let skips = 0;

  const run = nonOverlapping(
    async () => {
      calls += 1;
      if (calls === 1) await firstRun;
    },
    () => {
      skips += 1;
    },
  );

  const active = run();
  assert.equal(calls, 1);
  assert.equal(await run(), "skipped");
  assert.equal(calls, 1);
  assert.equal(skips, 1);

  releaseFirst();
  assert.equal(await active, "completed");
  assert.equal(await run(), "completed");
  assert.equal(calls, 2);

  let shouldFail = true;
  const runAfterFailure = nonOverlapping(
    async () => {
      if (shouldFail) {
        shouldFail = false;
        throw new Error("expected");
      }
    },
    () => assert.fail("a completed failure must release the guard"),
  );

  await assert.rejects(runAfterFailure(), /expected/);
  assert.equal(await runAfterFailure(), "completed");

  await stopped();
}

/** The process ends with the stop, so this comes last. */
async function stopped() {
  let endRun!: () => void, ended = false, begunAfterwards = 0;
  const begun = new Promise<void>((resolve) => { endRun = resolve; });
  const scheduled = nonOverlapping(async () => { begunAfterwards += 1; }, () => undefined);
  finishWorkOnStop({
    server: { close() {} } as unknown as Server,
    logger: new StructuredLogger("error"),
    endStreams() {},
    finishWork: async () => {},
    release: async () => {
      assert.equal(ended, true, "the stop waits for the run that has begun");
      console.log("scheduling self-check: OK");
    },
  });
  const active = unlessStopping(async () => { await begun; ended = true; });
  handleStopSignal("SIGTERM");
  assert.deepEqual([await scheduled(), await unlessStopping(async () => { begunAfterwards += 1; })], ["skipped", "skipped"]);
  assert.equal(begunAfterwards, 0, "nothing begins after the signal");
  // A stop that does not wait has released everything by the next turn.
  await new Promise((resolve) => setImmediate(resolve));
  endRun();
  assert.equal(await active, "completed");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
