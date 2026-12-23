// Runs the jobs of a plan and says what happened to every step. It knows
// nothing about Docker: the executor opens a job and runs its steps.
//
// Guarantees: every step of every job ends up in the outcome; a step is
// `passed` only when its command exited 0; a failure stops only the steps that
// need it; a step that could not start is `blocked`, which fails the run.
// Nothing waits for ever: a step that exceeds its `minutes` fails and ends its
// job, which removes the job's containers with every process in them, and
// opening and closing a job have limits too.

export const RESULTS = Object.freeze({ passed: "passed", failed: "failed", blocked: "blocked", notRun: "not-run" });

const OPEN_MINUTES = 10, CLOSE_MINUTES = 5;
export const timeLimit = minutes => AbortSignal.timeout(minutes * 60_000);
export const outcome = (job, step, result, { seconds = 0, reason = "", log = null, retried = [] } = {}) =>
  ({ job: job.name, name: step.name, id: [step.id, ...step.args].join(" "), result, seconds, reason, log, retried });
export const skipped = (job, reason) => job.steps.map(step => step.notRun
  ? outcome(job, step, RESULTS.notRun, { reason: step.notRun })
  : outcome(job, step, RESULTS.blocked, { reason }));

// The steps `--fast` runs. They never need a database, a browser or another job.
export const fastJobs = jobs => jobs
  .map(job => ({ ...job, postgres: false, needs: [], evidence: [], steps: job.steps.filter(step => step.fast) }))
  .filter(job => job.steps.length);

export function validatePlan(jobs) {
  const seen = new Set();
  for (const job of jobs) {
    for (const need of job.needs ?? []) if (!seen.has(need)) throw new Error(`${job.id} needs ${need}, which is not an earlier job`);
    if (seen.has(job.id)) throw new Error(`Duplicate job ${job.id}`);
    seen.add(job.id);
    const steps = new Set();
    for (const step of job.steps) {
      for (const need of step.needs) if (!steps.has(need)) throw new Error(`${job.id}/${step.id} needs ${need}, which is not an earlier step`);
      if (!(step.minutes > 0)) throw new Error(`${job.id}/${step.id} has no time limit`);
      steps.add(step.id);
    }
  }
  if (!seen.size) throw new Error("The plan has no jobs");
}

async function runStep(session, job, step, signal) {
  const start = performance.now();
  const limit = timeLimit(step.minutes);
  let end = {}, reason;
  try {
    end = await session.step(step, AbortSignal.any([signal, limit]));
    reason = `exit ${end.code}`;
  } catch (error) {
    end = { log: error.log };
    reason = error.message || "did not finish";
  }
  const hung = limit.aborted && !signal.aborted;
  const passed = end.code === 0 && !hung;
  if (hung) reason = `stopped: still running after ${step.minutes} minutes`;
  const seconds = (performance.now() - start) / 1000;
  return { hung, ...outcome(job, step, passed ? RESULTS.passed : RESULTS.failed, { seconds, reason: passed ? "" : reason, log: end.log, retried: end.retried }) };
}

async function runSteps(job, open, signal) {
  let session;
  try {
    session = await open(job, AbortSignal.any([signal, timeLimit(OPEN_MINUTES)]));
  } catch (error) {
    return skipped(job, `the job could not start: ${error.message}`);
  }
  const results = [];
  const passed = new Set();
  let ended = "";
  for (const step of job.steps) {
    const missing = step.needs.find(need => !passed.has(need));
    if (step.notRun) results.push(outcome(job, step, RESULTS.notRun, { reason: step.notRun }));
    else if (ended) results.push(outcome(job, step, RESULTS.blocked, { reason: ended }));
    else if (missing) results.push(outcome(job, step, RESULTS.blocked, { reason: `needs "${missing}", which did not pass` }));
    else {
      const { hung, ...result } = await runStep(session, job, step, signal);
      if (hung) ended = `"${step.id}" hung, which ended the job`;
      if (result.result === RESULTS.passed) passed.add(step.id);
      results.push(result);
    }
  }
  await session.close(timeLimit(CLOSE_MINUTES));
  return results;
}

// Starts jobs in plan order, at most `atOnce` together. Rejects when the
// signal aborts or a job cannot be cleaned up, after every open job has closed.
export async function runJobs({ jobs, atOnce, open, signal, onJob = () => {} }) {
  const waiting = [...jobs];
  const running = new Map();
  const done = new Map();
  let failure = null;

  // What an abort cut short is not a verdict, so it is not reported as one.
  const settle = (job, steps) => { done.set(job.id, steps); if (!signal.aborted) onJob(job, steps); };
  const start = job => running.set(job.id, runSteps(job, open, signal)
    .then(steps => settle(job, steps), error => { failure ??= error; })
    .finally(() => running.delete(job.id)));

  while ((waiting.length && !failure && !signal.aborted) || running.size) {
    for (const job of failure || signal.aborted ? [] : [...waiting]) {
      const needs = job.needs ?? [];
      if (needs.some(need => !done.has(need))) continue;
      const broken = needs.find(need => done.get(need).some(({ result }) => result !== RESULTS.passed));
      const idle = job.steps.every(step => step.notRun);
      if (!idle && !broken && running.size >= atOnce) continue;
      waiting.splice(waiting.indexOf(job), 1);
      if (idle || broken) settle(job, skipped(job, `needs the job "${broken}", which did not pass`));
      else start(job);
    }
    if (running.size) await Promise.race(running.values());
  }
  if (failure) throw failure;
  signal.throwIfAborted();
  return jobs.flatMap(job => done.get(job.id));
}
