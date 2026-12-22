// Test support for run.test.mjs: an executor without containers.
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

// Runs the steps as plain processes in the checkout.
export const localExecutor = marker => async ({ checkout, sha, logDir }) => ({
  versions: async () => ({ fixture: "1" }),
  cleanUp: async () => {},
  open: async job => ({
    close: async () => {},
    step: (step, signal) => new Promise((resolve, reject) => {
      const log = join(logDir, `${job.id}-${step.id}.log`);
      writeFileSync(log, "");
      const child = spawn(join(checkout, "scripts/ci.sh"), ["step", step.id, ...step.args], {
        env: { ...process.env, GITHUB_WORKSPACE: checkout, GITHUB_SHA: sha, MARKER: marker }, stdio: "ignore", detached: true,
      });
      const stop = () => process.kill(-child.pid, "SIGKILL");
      signal.addEventListener("abort", stop, { once: true });
      child.once("error", reject);
      child.once("close", code => { signal.removeEventListener("abort", stop); signal.aborted ? reject(Object.assign(new Error("stopped"), { log })) : resolve({ code, log }); });
    }),
  }),
});
