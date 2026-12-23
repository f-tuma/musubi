// Runs the checks of one commit on this machine. Usage: see scripts/ci.sh.
//
// Guarantees:
// - A commit is tested, never a working tree: a dirty tree is refused, and the
//   run works in its own clone, with the plan and steps of that commit.
// - A result is published only by a run that reached its end. An interrupted
//   or broken run publishes nothing and leaves an earlier result alone.
// - One full and one `--fast` run at a time. Each owns fixed names for its
//   directory, containers and images, so whatever it finds there when its turn
//   comes was left by a run that was killed, and is removed first.
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { createDockerExecutor, removeRun, removeTree } from "./docker.mjs";
import { HOLD, exec, hold } from "./host.mjs";
import { EXIT, pruneLogs, resultPath, summary, verdict, writeResult } from "./result.mjs";
import { RESULTS, fastJobs, runJobs, skipped, timeLimit, validatePlan } from "./schedule.mjs";

const AT_ONCE = 3, PREPARE_MINUTES = 30;
const SIGNALS = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 };

// The only steps a run may leave out, as `<job>/<step>`. They are listed here
// and not in the plan, so the commit under test cannot add to them.
const NO_ARM = "needs a native ARM64 machine: this one is x86-64 without emulation, and QEMU crashes during `pnpm deploy`";
const NO_XCODE = "needs macOS with Xcode 26.6";
export const NOT_RUN = Object.freeze({
  "docker-api-arm64/image": NO_ARM,
  "docker-web-arm64/image": NO_ARM,
  "ios-widgets/apple-toolchain": NO_XCODE,
  "ios-widgets/ios-storage": `${NO_XCODE}: the widget store uses App Group containers and NSFileCoordinator, which Linux Foundation lacks`,
  "ios-widgets/ios-extension": NO_XCODE,
  "ios-widgets/ios-pods": "needs macOS with CocoaPods",
  "ios-widgets/ios-app": NO_XCODE,
});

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
  return { sha: sha.stdout.trim(), runner: (await exec("git", ["-C", repo, "rev-parse", "HEAD"])).stdout.trim() };
}

async function checkOut(repo, sha, path, signal) {
  const common = (await exec("git", ["-C", repo, "rev-parse", "--path-format=absolute", "--git-common-dir"], { signal })).stdout.trim();
  await exec("git", ["clone", "--quiet", "--local", "--no-checkout", common, path], { signal });
  await exec("git", ["-C", path, "-c", "advice.detachedHead=false", "checkout", "--quiet", "--detach", sha], { signal });
}

async function loadPlan(checkout, mode, notRun) {
  const path = join(checkout, "scripts/ci/plan.mjs");
  if (!existsSync(path)) throw new Refused("This commit has no scripts/ci/plan.mjs, so it predates the local CI");
  const plan = await import(pathToFileURL(path).href);
  const all = plan.jobs.map(job => ({ ...job, steps: job.steps.map(step => ({ ...step, notRun: notRun[`${job.id}/${step.id}`] })) }));
  const jobs = mode === "fast" ? fastJobs(all) : all;
  validatePlan([plan.install]);
  validatePlan(jobs);
  return { ...plan, jobs };
}

async function runPlan({ plan, executor, signal, print }) {
  const progress = (job, steps) => {
    const result = steps.every(step => step.result === RESULTS.notRun) ? "not run" : verdict(steps);
    print(`${new Date().toTimeString().slice(0, 8)} ${result.padEnd(10)} ${job.name}`);
  };
  const run = jobs => runJobs({ jobs, atOnce: AT_ONCE, open: executor.open, signal, onJob: progress });
  const installed = await run([plan.install]);
  const rest = verdict(installed) === "passed" ? await run(plan.jobs)
    : plan.jobs.flatMap(job => skipped(job, "the dependencies could not be installed"));
  return [...installed, ...rest];
}

// Waits until this is the only run of its mode and, for a full run, until
// `heavy` lets it start. Inside `heavy scripts/ci.sh` heavy lets it through.
// The lock comes after the turn, never before it: a run that holds the lock is
// then never waiting for a turn that the next run already has.
async function takeTurn({ mode, heavy, cacheDir, signal, print }) {
  await mkdir(cacheDir, { recursive: true });
  const locked = ["flock", "--close", join(cacheDir, `${mode}.lock`), "sh", "-c", HOLD];
  const [command, ...args] = mode === "full" ? [heavy, ...locked] : locked;
  print(`Waiting for a turn${mode === "full" ? " (heavy --status shows the queue)" : ""}`);
  const asked = performance.now();
  const release = await hold(command, args, signal);
  const waitSeconds = (performance.now() - asked) / 1000;
  print(`Started after waiting ${Math.round(waitSeconds)}s`);
  return { release, waitSeconds };
}

export async function runCi({
  argv, repo, signal, print = console.log,
  cacheDir = join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "musubi-ci/musubi"),
  stateDir = join(process.env.XDG_STATE_HOME || join(homedir(), ".local/state"), "musubi-ci/musubi"),
  heavy = "heavy", notRun = NOT_RUN, createExecutor = createDockerExecutor, cleanUp = removeRun,
}) {
  const { mode, commit } = parseArguments(argv);
  const { sha, runner } = await resolveCommit(repo, commit);
  if (mode === "full") {
    await exec(heavy, ["--status"]).catch(cause => {
      throw new Refused(`A full run must not start without a working ${heavy}: ${cause.message}`);
    });
  }
  const { release, waitSeconds } = await takeTurn({ mode, heavy, cacheDir, signal, print });
  try {
    const start = new Date();
    const runDir = join(cacheDir, `run-${mode}`), logsDir = join(stateDir, `logs-${mode}`);
    const logDir = join(logsDir, `${sha}.${start.getTime()}`);
    const path = resultPath(stateDir, sha, mode);
    const clear = async () => {
      await cleanUp(mode);
      await removeTree(runDir);
    };
    await mkdir(logsDir, { recursive: true });
    await clear();
    await pruneLogs(stateDir, logsDir);
    let result;
    try {
      try {
        for (const directory of [runDir, logDir]) await mkdir(directory);
        print(`Testing ${sha} (${mode}), logs in ${logDir}`);
        const checkout = join(runDir, "checkout");
        const limit = timeLimit(PREPARE_MINUTES), preparing = AbortSignal.any([signal, limit]);
        let plan, executor;
        try {
          await checkOut(repo, sha, checkout, preparing);
          plan = await loadPlan(checkout, mode, notRun);
          executor = await createExecutor({ checkout, mode, runDir, cacheDir: join(cacheDir, "shared"), sha, atOnce: AT_ONCE, logDir, signal: preparing, postgresImage: plan.POSTGRES_IMAGE });
        } catch (cause) {
          throw limit.aborted && !signal.aborted ? new Error(`The checkout and the tool image took more than ${PREPARE_MINUTES} minutes`, { cause }) : cause;
        }
        const steps = await runPlan({ plan, executor, signal, print });
        const end = new Date();
        result = {
          schemaVersion: 1, repo: "musubi", sha, runner, mode, result: verdict(steps),
          start: start.toISOString(), end: end.toISOString(), seconds: tenths((end - start) / 1000), waitSeconds: tenths(waitSeconds),
          steps: steps.map(step => ({ ...step, seconds: tenths(step.seconds) })),
          versions: executor.versions, log: logDir,
        };
      } finally {
        await clear();
      }
      signal.throwIfAborted();
      await writeResult(path, result);
    } finally {
      // Also those of this run, unless its result is published.
      await pruneLogs(stateDir, logsDir);
    }
    print(`\n${summary(result, path)}`);
    return EXIT[result.result];
  } finally {
    await release();
  }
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
