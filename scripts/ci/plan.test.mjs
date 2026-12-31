// The workflow files and the local plan list the same jobs and steps, and
// every step they name exists. This is what lets either one be switched on.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { POSTGRES_IMAGE, install, jobs } from "./plan.mjs";
import { NOT_RUN } from "./run.mjs";
import { fastJobs, validatePlan } from "./schedule.mjs";

const read = path => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const quality = read(".github/workflows/quality.yml");
const ios = read(".github/workflows/ios-widgets.yml");
const script = read("scripts/ci/steps.sh");

const blocks = workflow => workflow.slice(workflow.indexOf("\njobs:\n") + 7).split(/(?=^ {2}[a-z][\w-]*:\n)/m).filter(block => /^ {2}[a-z]/.test(block));

// One entry per GitHub job, with its matrix filled in.
function workflowJobs(workflow) {
  return blocks(workflow).flatMap(block => {
    const name = /^ {4}name: (.+)$/m.exec(block)[1];
    const steps = [...block.split(/(?=^ {6}- )/m).slice(1)].flatMap(step => {
      const call = /run: scripts\/ci\.sh step (.+)$/m.exec(step)?.[1];
      return call ? [{ call, name: /name: (.+)$/m.exec(step)?.[1], only: /if: matrix\.shard == (\d)/.exec(step)?.[1] }] : [];
    });
    if (name.includes("matrix.shard")) {
      const shards = /shard: \[(.+)\]/.exec(block)[1].split(", ");
      return shards.map(shard => ({
        name: name.replace("${{ matrix.shard }}", shard),
        postgres: /image: (postgres:\S+)/.exec(block)?.[1],
        steps: steps.filter(step => !step.only || step.only === shard).map(step => ({ ...step, call: step.call.replace("${{ matrix.shard }}", shard) })),
      }));
    }
    if (name.includes("matrix.name")) {
      return [...block.matchAll(/- name: (.+)\n {12}dockerfile: (.+)\n {12}scope: .+\n {12}platform: (.+)\n/g)]
        .map(([, label, dockerfile, platform]) => ({ name: name.replace("${{ matrix.name }}", label), image: { dockerfile, platform }, steps }));
    }
    return [{ name, postgres: /image: (postgres:\S+)/.exec(block)?.[1], steps }];
  });
}

// `install` runs once for all local jobs; `browser-system` prepares a GitHub
// runner the way scripts/ci/Dockerfile prepares the local image.
const localCalls = steps => steps.filter(({ call }) => !["install", "browser-system"].includes(call));
const github = [...workflowJobs(quality), ...workflowJobs(ios)];

test("the local plan has exactly the jobs of both workflows", () => {
  assert.equal(github.length, 23);
  assert.deepEqual(jobs.map(job => job.name).sort(), github.map(job => job.name).sort());
});

test("every job runs the same steps in the same order in both places", () => {
  for (const job of github.filter(job => !job.image)) {
    const local = jobs.find(({ name }) => name === job.name);
    const calls = localCalls(job.steps);
    const shared = local.steps.filter(step => !step.localOnly);
    assert.deepEqual(shared.map(step => [step.id, ...step.args].join(" ")), calls.map(({ call }) => call), job.name);
    calls.forEach((step, index) => step.name && assert.equal(shared[index].name, step.name));
    assert.equal(local.postgres ? POSTGRES_IMAGE : undefined, job.postgres, job.name);
  }
});

test("the only step GitHub does not list is one that pnpm check runs there", () => {
  assert.deepEqual(jobs.flatMap(job => job.steps.filter(step => step.localOnly).map(step => step.id)), ["texts"]);
  const { scripts } = JSON.parse(read("package.json"));
  assert.match(script, /^step_texts\(\) \{ pnpm i18n:check; \}$/m);
  assert.match(scripts.check, /pnpm check:contracts/);
  assert.match(scripts["check:contracts"], /pnpm i18n:check/);
});

test("every image of the matrix is built locally or listed as NOT RUN", () => {
  for (const job of github.filter(job => job.image)) {
    const { id, steps: [step] } = jobs.find(({ name }) => name === job.name);
    assert.equal(step.args[1], job.image.dockerfile);
    assert.equal(`${id}/${step.id}` in NOT_RUN, job.image.platform !== "linux/amd64", job.name);
  }
});

test("NOT RUN lists steps of the plan, none of them in a job that has to pass", () => {
  const steps = jobs.flatMap(job => job.steps.map(step => `${job.id}/${step.id}`));
  assert.deepEqual(Object.keys(NOT_RUN).filter(key => !steps.includes(key)), []);
  assert.deepEqual([...new Set(Object.keys(NOT_RUN).map(key => key.split("/")[0]))], ["docker-api-arm64", "docker-web-arm64", "ios-widgets"]);
  assert.ok(Object.values(NOT_RUN).every(Boolean));
});

test("the workflows keep no command of their own that the local run would miss", () => {
  // GitHub plumbing: the Gradle cache of its runners, its summary, its cleanup.
  const plumbing = [/^mkdir -p "\$RUNNER_TEMP\/android-ci"\n[^]*restore\.start"$/, /^date \+%s%3N > "\$RUNNER_TEMP\/android-ci\/(?:restore\.end|save\.start)"$/,
    /^if \[ -f "\$RUNNER_TEMP\/android-ci\/save\.start"[^]*android_ci_report\.py[^]*android_ci_toolchain\.py[^]*$/, /^docker rm -f musubi-web-smoke \|\| true$/];
  for (const workflow of [quality, ios]) {
    const commands = [...workflow.matchAll(/^( +)(?:- )?run: (?:\|\n((?:\1 {2,}.*\n|\n)+)|(.+)\n)/gm)]
      .map(([, , block, line]) => (line ?? block.replace(/^ {10}/gm, "")).trim());
    assert.equal(commands.length, workflow.match(/\brun: /g).length, "every run step was read");
    for (const command of commands) {
      assert.ok(/^scripts\/ci\.sh step [a-z]/.test(command) || plumbing.some(pattern => pattern.test(command)), `Move this command into scripts/ci/steps.sh:\n${command}`);
    }
  }
});

test("every step that is called exists, and every step that exists is called", () => {
  const defined = [...script.matchAll(/^step_(\w+)\(\)/gm)].map(([, name]) => name.replaceAll("_", "-")).sort();
  const called = new Set([install, ...jobs].flatMap(job => job.steps.map(step => step.id)).concat("browser-system"));
  assert.deepEqual([...called].sort(), defined);
});

test("every container a step starts is tied to its job", () => {
  const functions = script.split(/^(?=\w+\(\))/m).filter(body => body.includes("docker run"));
  assert.equal(functions.length, 4);
  for (const body of functions) assert.match(body, /<<< "\$CI_CONTAINER_ARGS/);
});

test("the plan is runnable and its fast part needs no database, image or other job", () => {
  validatePlan([install]);
  validatePlan(jobs);
  const fast = fastJobs(jobs);
  validatePlan(fast);
  assert.ok(fast.length > 0);
  assert.ok(fast.every(job => !job.postgres && !job.needs.length && job.steps.every(step => step.fast && !(`${job.id}/${step.id}` in NOT_RUN))));
});

test("the local run keeps every conformance file the workflow uploads", () => {
  const upload = /name: standalone-sync-conformance\n\s+path: \|\n((?:\s+\$\{\{ runner\.temp \}\}\/\S+\n)+)/.exec(quality);
  assert.ok(upload, "the conformance upload step is missing");
  const uploaded = upload[1].trim().split(/\n\s*/).map(path => path.replace("${{ runner.temp }}/", "temp/").replace(/\/$/, ""));
  const kept = jobs.find(job => job.id === "integration-1").evidence;
  for (const path of uploaded) assert.ok(kept.includes(path), `Keep ${path} in the evidence of integration-1`);
  for (const path of ["temp/sync-alpha-host-compat.json.output", "temp/sync-alpha-reference-db.json.conformance.json.output"]) assert.ok(kept.includes(path), path);
});
