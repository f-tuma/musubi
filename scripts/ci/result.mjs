// The result of a run: one JSON file per commit and mode, and the summary to
// paste into a pull request.
import { open, readFile, readdir, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import { RESULTS } from "./schedule.mjs";

export const EXIT = Object.freeze({ passed: 0, failed: 1, refused: 2, incomplete: 3 });

// `incomplete` is not a pass: everything that ran passed, but not everything ran.
export function verdict(steps) {
  const count = result => steps.filter(step => step.result === result).length;
  const passed = count(RESULTS.passed), notRun = count(RESULTS.notRun);
  if (!passed || passed + notRun !== steps.length) return "failed";
  return notRun ? "incomplete" : "passed";
}

export const resultPath = (stateDir, sha, mode) => join(stateDir, `${sha}${mode === "fast" ? ".fast" : ""}.json`);

// The rename is what publishes a result; a reader sees the old file or the
// complete new one.
export async function writeResult(path, result, runId) {
  const staged = join(dirname(path), `.${basename(path)}.${runId}`);
  try {
    const file = await open(staged, "wx");
    try {
      await file.writeFile(`${JSON.stringify(result, null, 2)}\n`);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(staged, path);
  } finally {
    await rm(staged, { force: true });
  }
}

// Removes the logs and staged files of runs that have ended and that no result
// points to: interrupted runs and results that a newer run replaced.
export async function pruneState(stateDir, isAlive) {
  const names = await readdir(stateDir);
  const kept = new Set();
  for (const name of names.filter(name => name.endsWith(".json"))) {
    kept.add(basename(JSON.parse(await readFile(join(stateDir, name), "utf8")).log));
  }
  const ended = name => !isAlive(name.slice(name.lastIndexOf(".") + 1));
  for (const name of names) {
    if (/^\..+\.json\.[^.]+$/.test(name) && ended(name)) await rm(join(stateDir, name), { force: true });
  }
  for (const name of await readdir(join(stateDir, "logs"))) {
    if (!kept.has(name) && ended(name)) await rm(join(stateDir, "logs", name), { recursive: true, force: true });
  }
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
    `${count(RESULTS.passed)} steps passed, ${count(RESULTS.failed)} failed, ${count(RESULTS.blocked)} blocked, ${count(RESULTS.notRun)} not run` +
      ` in ${duration(result.seconds)}${result.mode === "full" ? ` (and ${duration(result.lockWaitSeconds)} waiting for the lock)` : ""}`,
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
  lines.push("", `Result: ${path}`);
  return lines.join("\n");
}
