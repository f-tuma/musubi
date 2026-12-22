// Runs the checks of one commit on this machine. Usage: see scripts/ci.sh.
//
// Guarantees:
// - A commit is tested, never a working tree: a dirty tree is refused, and the
//   run works in its own clone, with the plan and steps of that commit.
// - A result is published only by a run that reached its end. An interrupted
//   or broken run publishes nothing and leaves an earlier result alone.
// - Containers, images, checkouts and logs of a run that did not finish are
//   removed, by the run itself or, if it was killed outright, by the next one.
import { existsSync } from "node:fs";
import { mkdir, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { createDockerExecutor, defaultAndroidHome, removeTree, sweepDocker } from "./docker.mjs";
import { exec, isRunAlive, ownRunId, requireHeavy, takeTurn } from "./host.mjs";
import { EXIT, pruneState, resultPath, summary, verdict, writeResult } from "./result.mjs";
import { RESULTS, fastJobs, runJobs, validatePlan } from "./schedule.mjs";

// Peak share of the machine, half of its 20 cores and 62 GB at most: `heavy`
// lets a second run work beside this one.
export const BUDGET = { cpus: 10, memoryGb: 28 };
const SIGNALS = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 };

const tenths = seconds => Math.round(seconds * 10) / 10;

class Refused extends Error {}

export function parseArguments(argv) {
  const options = { mode: "full", commit: "HEAD" };
  const commits = [];
  for (const argument of argv) {
    if (argument === "--fast") options.mode = "fast";
    else if (argument.startsWith("-") || !argument) throw new Refused(`Unknown option "${argument}". Usage: scripts/ci.sh [--fast] [commit]`);
    else commits.push(argument);
  }
  if (commits.length > 1) throw new Refused("Usage: scripts/ci.sh [--fast] [commit]");
  return { ...options, commit: commits[0] ?? options.commit };
}

async function resolveCommit(repo, commit) {
  const git = (...args) => exec("git", ["-C", repo, ...args], { check: false });
  const status = await git("status", "--porcelain");
  if (status.code !== 0) throw new Refused(status.stderr.trim());
  if (status.stdout) throw new Refused(`The working tree is not clean, so what you see is not what would be tested:\n${status.stdout}Commit or remove these changes first.`);
  const sha = await git("rev-parse", "--verify", "--quiet", "--end-of-options", `${commit}^{commit}`);
  if (sha.code !== 0) throw new Refused(`Not a commit: ${commit}`);
  return sha.stdout.trim();
}

async function checkOut(repo, sha, path, signal) {
  const common = (await exec("git", ["-C", repo, "rev-parse", "--path-format=absolute", "--git-common-dir"], { signal })).stdout.trim();
  await exec("git", ["clone", "--quiet", "--local", "--no-checkout", common, path], { signal });
  await exec("git", ["-C", path, "-c", "advice.detachedHead=false", "checkout", "--quiet", "--detach", sha], { signal });
}

async function loadPlan(checkout, mode) {
  const path = join(checkout, "scripts/ci/plan.mjs");
  if (!existsSync(path)) throw new Refused("This commit has no scripts/ci/plan.mjs, so it predates the local CI");
  const plan = await import(pathToFileURL(path).href);
  const jobs = mode === "fast" ? fastJobs(plan.jobs) : plan.jobs;
  validatePlan([plan.install], BUDGET);
  validatePlan(jobs, BUDGET);
  return { ...plan, jobs };
}

async function sweep({ stateDir, runsDir, sweepExecutor }) {
  await sweepExecutor(isRunAlive);
  for (const name of await readdir(runsDir)) if (!isRunAlive(name)) await removeTree(join(runsDir, name));
  await pruneState(stateDir, isRunAlive);
}

async function runPlan({ plan, executor, mode, heavy, signal, print }) {
  const progress = (job, steps) => {
    const result = steps.every(step => step.result === RESULTS.notRun) ? "not run" : verdict(steps);
    print(`${new Date().toTimeString().slice(0, 8)} ${result.padEnd(10)} ${job.name}`);
  };
  const run = jobs => runJobs({ jobs, budget: BUDGET, open: executor.open, signal, onJob: progress });
  const installed = await run([plan.install]);
  if (verdict(installed) !== "passed") {
    const reason = "the dependencies could not be installed";
    const rest = plan.jobs.flatMap(job => job.steps.map(step => ({
      job: job.name, name: step.name, id: [step.id, ...step.args].join(" "), seconds: 0, log: null,
      result: step.notRun ? RESULTS.notRun : RESULTS.blocked, reason: step.notRun || reason,
    })));
    return { steps: [...installed, ...rest], waitSeconds: 0 };
  }
  if (mode === "fast") return { steps: [...installed, ...await run(plan.jobs)], waitSeconds: 0 };
  print("Waiting for a turn (heavy --status shows the queue)");
  const asked = performance.now();
  const release = await takeTurn(heavy, signal);
  const waitSeconds = (performance.now() - asked) / 1000;
  print(`Started after waiting ${Math.round(waitSeconds)}s`);
  try {
    return { steps: [...installed, ...await run(plan.jobs)], waitSeconds };
  } finally {
    await release();
  }
}

export async function runCi({
  argv, repo, signal, print = console.log,
  cacheDir = join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "musubi-ci/musubi"),
  stateDir = join(process.env.XDG_STATE_HOME || join(homedir(), ".local/state"), "musubi-ci/musubi"),
  heavy = "heavy",
  createExecutor = createDockerExecutor, sweepExecutor = sweepDocker,
}) {
  const { mode, commit } = parseArguments(argv);
  const sha = await resolveCommit(repo, commit);
  if (mode === "full") await requireHeavy(heavy);
  const runId = ownRunId();
  const runsDir = join(cacheDir, "runs"), runDir = join(runsDir, runId);
  const logDir = join(stateDir, "logs", `${sha}.${mode}.${runId}`);
  for (const directory of [runsDir, join(stateDir, "logs")]) await mkdir(directory, { recursive: true });
  await sweep({ stateDir, runsDir, sweepExecutor });

  const start = new Date();
  let executor = null, result = null, published = false;
  try {
    for (const directory of [runDir, logDir]) await mkdir(directory);
    print(`Testing ${sha} (${mode}), logs in ${logDir}`);
    const checkout = join(runDir, "checkout");
    await checkOut(repo, sha, checkout, signal);
    const plan = await loadPlan(checkout, mode);
    executor = await createExecutor({
      checkout, runId, runDir, cacheDir: join(cacheDir, "shared"), sha, logDir, signal,
      postgresImage: plan.POSTGRES_IMAGE, androidHome: defaultAndroidHome(),
    });
    const versions = await executor.versions();
    const { steps, waitSeconds } = await runPlan({ plan, executor, mode, heavy, signal, print });
    const end = new Date();
    result = {
      schemaVersion: 1, repo: "musubi", sha, mode, result: verdict(steps),
      start: start.toISOString(), end: end.toISOString(),
      // Without the time spent waiting for its turn.
      seconds: tenths((end - start) / 1000 - waitSeconds), waitSeconds: tenths(waitSeconds),
      steps: steps.map(step => ({ ...step, seconds: tenths(step.seconds) })),
      versions, log: logDir,
    };
  } finally {
    try {
      await executor?.cleanUp();
    } finally {
      await removeTree(runDir);
      if (!result) await removeTree(logDir);
    }
  }
  signal.throwIfAborted();
  const path = resultPath(stateDir, sha, mode);
  try {
    await writeResult(path, result, runId);
    published = true;
  } finally {
    if (!published) await removeTree(logDir);
  }
  await pruneState(stateDir, id => id !== runId && isRunAlive(id));
  print(`\n${summary(result, path)}`);
  return EXIT[result.result];
}

// The exit code of a whole run, with signals turned into an orderly stop.
export async function main(options) {
  const interruption = new AbortController();
  let code = null;
  const handlers = Object.entries(SIGNALS).map(([name, status]) => [name, () => {
    if (code === null) console.error(`\n${name}: stopping and cleaning up, no result is written`);
    code ??= status;
    interruption.abort(new Error(name));
  }]);
  for (const [name, handler] of handlers) process.on(name, handler);
  try {
    return await runCi({ ...options, signal: interruption.signal });
  } catch (error) {
    if (error === interruption.signal.reason) return code;
    console.error(error instanceof Refused ? error.message : error);
    return EXIT.refused;
  } finally {
    for (const [name, handler] of handlers) process.off(name, handler);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = await main({ argv: process.argv.slice(2), repo: fileURLToPath(new URL("../../", import.meta.url)) });
}
