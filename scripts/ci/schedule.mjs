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
const timeLimit = minutes => AbortSignal.timeout(minutes * 60_000);
const needsRunning = job => job.steps.some(step => !step.notRun);
const outcome = (job, step, result, seconds = 0, reason = "", log = null) =>
  ({ job: job.name, name: step.name, id: [step.id, ...step.args].join(" "), result, seconds, reason, log });

// The steps `--fast` runs. They never need a database, a browser or another job.
export const fastJobs = jobs => jobs
  .map(job => ({ ...job, postgres: false, needs: [], evidence: [], steps: job.steps.filter(step => step.fast) }))
  .filter(job => job.steps.length);

// What is left of a job's share for the container its steps run in.
export function ownShare({ cpus, memoryGb, postgres, service }) {
  for (const part of [postgres, service]) if (part) { cpus -= part.cpus; memoryGb -= part.memoryGb; }
  return { cpus, memoryGb };
}

export function validatePlan(jobs, budget) {
  const seen = new Set();
  for (const job of jobs) {
    for (const need of job.needs ?? []) if (!seen.has(need)) throw new Error(`${job.id} needs ${need}, which is not an earlier job`);
    if (seen.has(job.id)) throw new Error(`Duplicate job ${job.id}`);
    seen.add(job.id);
    const steps = new Set();
    for (const step of job.steps) {
      for (const need of step.needs) if (!steps.has(need)) throw new Error(`${job.id}/${step.id} needs ${need}, which is not an earlier step`);
      if (!step.notRun && !(step.minutes > 0)) throw new Error(`${job.id}/${step.id} has no time limit`);
      steps.add(step.id);
    }
    const own = ownShare(job);
    if (needsRunning(job) && !(own.cpus > 0 && own.memoryGb > 0)) throw new Error(`${job.id} leaves nothing for its own container`);
    if (needsRunning(job) && !(job.cpus <= budget.cpus && job.memoryGb <= budget.memoryGb)) {
      throw new Error(`${job.id} does not fit the budget of ${budget.cpus} CPUs and ${budget.memoryGb} GB`);
    }
  }
  if (!seen.size) throw new Error("The plan has no jobs");
}

async function runSteps(job, open, signal) {
  const results = [];
  const passed = new Set();
  let session = null, unavailable = "", hung = "";
  try {
    session = await open(job, AbortSignal.any([signal, timeLimit(OPEN_MINUTES)]));
  } catch (error) {
    unavailable = `the job could not start: ${error.message}`;
  }
  for (const step of job.steps) {
    const missing = step.needs.find(need => !passed.has(need));
    if (step.notRun) results.push(outcome(job, step, RESULTS.notRun, 0, step.notRun));
    else if (unavailable) results.push(outcome(job, step, RESULTS.blocked, 0, unavailable));
    else if (hung) results.push(outcome(job, step, RESULTS.blocked, 0, `"${hung}" hung, which ended the job`));
    else if (missing) results.push(outcome(job, step, RESULTS.blocked, 0, `needs "${missing}", which did not pass`));
    else {
      const start = performance.now();
      const limit = timeLimit(step.minutes);
      let reason, log = null;
      try {
        const end = await session.step(step, AbortSignal.any([signal, limit]));
        log = end.log;
        reason = end.code === 0 ? "" : `exit ${end.code}`;
      } catch (error) {
        reason = error.message;
        log = error.log ?? null;
      }
      if (limit.aborted && !signal.aborted) {
        reason = `stopped: still running after ${step.minutes} minutes`;
        hung = step.id;
      }
      const seconds = (performance.now() - start) / 1000;
      if (!reason) passed.add(step.id);
      results.push(outcome(job, step, reason ? RESULTS.failed : RESULTS.passed, seconds, reason, log));
    }
  }
  await session?.close({ failed: results.some(({ result }) => result === RESULTS.failed), signal: timeLimit(CLOSE_MINUTES) });
  return results;
}

// Starts jobs in plan order whenever one fits the budget. Rejects when the
// signal aborts or a job cannot be cleaned up, after every open job has closed.
export async function runJobs({ jobs, budget, open, signal, onJob = () => {} }) {
  const waiting = [...jobs];
  const running = new Map();
  const done = new Map();
  const free = { ...budget };
  let failure = null;

  // What an abort cut short is not a verdict, so it is not reported as one.
  const settle = (job, steps) => { done.set(job.id, steps); if (!signal.aborted) onJob(job, steps); };
  const start = job => {
    free.cpus -= job.cpus;
    free.memoryGb -= job.memoryGb;
    running.set(job.id, runSteps(job, open, signal).then(steps => settle(job, steps), error => { failure ??= error; }).finally(() => {
      free.cpus += job.cpus;
      free.memoryGb += job.memoryGb;
      running.delete(job.id);
    }));
  };

  while ((waiting.length && !failure && !signal.aborted) || running.size) {
    for (const job of failure || signal.aborted ? [] : [...waiting]) {
      if ((job.needs ?? []).some(need => !done.has(need))) continue;
      const broken = (job.needs ?? []).find(need => done.get(need).some(({ result }) => result !== RESULTS.passed));
      const idle = !needsRunning(job);
      if (!idle && !broken && (job.cpus > free.cpus || job.memoryGb > free.memoryGb)) continue;
      waiting.splice(waiting.indexOf(job), 1);
      if (idle || broken) {
        settle(job, job.steps.map(step => step.notRun
          ? outcome(job, step, RESULTS.notRun, 0, step.notRun)
          : outcome(job, step, RESULTS.blocked, 0, `needs the job "${broken}", which did not pass`)));
      } else start(job);
    }
    if (running.size) await Promise.race(running.values());
  }
  if (failure) throw failure;
  signal.throwIfAborted();
  return jobs.flatMap(job => done.get(job.id));
}
