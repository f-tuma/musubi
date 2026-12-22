// The result of a run: one JSON file per commit and mode, and the summary to
// paste into a pull request.
import { open, readFile, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";

import { RESULTS } from "./schedule.mjs";

export const EXIT = Object.freeze({ passed: 0, failed: 1, refused: 2, incomplete: 3 });

// `incomplete`: every step passed except those that run.mjs lists as NOT RUN.
export function verdict(steps) {
  const count = result => steps.filter(step => step.result === result).length;
  const passed = count(RESULTS.passed), notRun = count(RESULTS.notRun);
  if (!passed || passed + notRun !== steps.length) return "failed";
  return notRun ? "incomplete" : "passed";
}

export const resultPath = (stateDir, sha, mode) => join(stateDir, `${sha}${mode === "fast" ? ".fast" : ""}.json`);

// The rename is what publishes a result; a reader sees the old file or the
// complete new one. It is staged among the run's logs, which go when it fails.
export async function writeResult(path, result) {
  const staged = join(result.log, "result.json");
  const file = await open(staged, "wx");
  try {
    await file.writeFile(`${JSON.stringify(result, null, 2)}\n`);
    await file.sync();
  } finally {
    await file.close();
  }
  await rename(staged, path);
}

// Removes the logs in `logsDir` that no result points to: those of interrupted
// runs and of results that a newer run replaced.
export async function pruneLogs(stateDir, logsDir) {
  const results = (await readdir(stateDir)).filter(name => name.endsWith(".json"));
  const kept = new Set(await Promise.all(results.map(async name => JSON.parse(await readFile(join(stateDir, name), "utf8")).log)));
  for (const name of await readdir(logsDir)) {
    if (!kept.has(join(logsDir, name))) await rm(join(logsDir, name), { recursive: true, force: true });
  }
}

// The tests a Playwright report marks as flaky: they failed and then passed.
export async function retriedTests(path) {
  const names = (suite, parents) => {
    const titles = suite.title ? [...parents, suite.title] : parents;
    const own = suite.specs.flatMap(spec => spec.tests.filter(test => test.status === "flaky")
      .map(test => [...titles, spec.title, `[${test.projectName}]`].join(" > ")));
    return [...own, ...(suite.suites ?? []).flatMap(child => names(child, titles))];
  };
  return JSON.parse(await readFile(path, "utf8")).suites.flatMap(suite => names(suite, []));
}

const duration = seconds => seconds < 60 ? `${Math.round(seconds)}s` : `${Math.floor(Math.round(seconds) / 60)}m${String(Math.round(seconds) % 60).padStart(2, "0")}s`;
const LABEL = { passed: "pass", failed: "FAIL", incomplete: "PART", "not-run": "NOT RUN" };

export function summary(result, path) {
  const steps = result.steps;
  const jobs = [...new Set(steps.map(step => step.job))].map(name => {
    const own = steps.filter(step => step.job === name);
    const idle = own.every(step => step.result === RESULTS.notRun);
    return { name, own, label: LABEL[idle ? RESULTS.notRun : verdict(own)], seconds: own.reduce((sum, step) => sum + step.seconds, 0) };
  });
  const count = value => steps.filter(step => step.result === value).length;
  const lines = [
    `Local CI ${result.mode}: ${result.result.toUpperCase()}  ${result.repo} ${result.sha}`,
    ...(result.mode === "fast" ? ["NOT THE GATE: --fast ran only the seconds-long steps. A full scripts/ci.sh has to pass before a merge."] : []),
    `Runner ${result.runner}`,
    `${count(RESULTS.passed)} steps passed, ${count(RESULTS.failed)} failed, ${count(RESULTS.blocked)} blocked, ${count(RESULTS.notRun)} not run` +
      ` in ${duration(result.seconds)}${result.mode === "full" ? ` (and ${duration(result.waitSeconds)} waiting for a turn)` : ""}`,
    "",
    ...jobs.map(job => `${job.label.padEnd(8)}${duration(job.seconds).padStart(7)}  ${job.name}`),
  ];
  const list = (title, value) => {
    const found = steps.filter(step => step.result === value);
    if (found.length) lines.push("", title, ...found.map(step => `- ${step.job} / ${step.name}: ${step.reason}${value === RESULTS.failed && step.log ? `\n    ${step.log}` : ""}`));
  };
  list("Failed:", RESULTS.failed);
  list("Blocked (counts as failed):", RESULTS.blocked);
  list("NOT RUN on this machine, so unproven:", RESULTS.notRun);
  const retried = steps.flatMap(step => step.retried.map(test => `- ${step.job}: ${test}`));
  if (retried.length) lines.push("", "Failed once and passed when retried:", ...retried);
  lines.push("", `Result: ${path}`);
  return lines.join("\n");
}
