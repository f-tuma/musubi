// The promises of scripts/ci.sh, against a small repository of its own and
// without Docker: the real runner, clone, steps and result files.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { ownRunId } from "./host.mjs";
import { localExecutor } from "./local-executor.mjs";
import { EXIT } from "./result.mjs";
import { runCi } from "./run.mjs";

const here = fileURLToPath(new URL(".", import.meta.url));
const step = (id, extra = {}) => ({ id, args: [], name: id, needs: [], fast: false, minutes: 1, ...extra });
const job = (id, steps, extra = {}) => ({ id, name: `Job ${id}`, cpus: 2, memoryGb: 2, steps, ...extra });

const STEPS = `
step_install() { echo installed > installed.txt; }
step_ok() { test -f installed.txt; echo fine; }
step_bad() { echo broken; return 7; }
step_hang() { echo "$BASHPID" > "$MARKER"; sleep 300; }
run_step() { local name="step_$1"; shift; cd "$GITHUB_WORKSPACE"; "$name" "$@"; }
`;

function fixture(t, jobs) {
  const root = mkdtempSync(join(tmpdir(), "musubi-ci-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  mkdirSync(join(repo, "scripts/ci"), { recursive: true });
  cpSync(join(here, "../ci.sh"), join(repo, "scripts/ci.sh"));
  writeFileSync(join(repo, "scripts/ci/steps.sh"), STEPS);
  const install = job("install", [step("install")], { install: true });
  const git = (...args) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" }).trim();
  const commit = plan => {
    writeFileSync(join(repo, "scripts/ci/plan.mjs"), `export const POSTGRES_IMAGE = "none";\nexport const install = ${JSON.stringify(install)};\nexport const jobs = ${JSON.stringify(plan)};\n`);
    git("add", "-A");
    git("commit", "--quiet", "--allow-empty", "-m", "fixture");
    return git("rev-parse", "HEAD");
  };
  git("init", "--quiet");
  const options = { repo, cacheDir: join(root, "cache"), stateDir: join(root, "state"), heavy: join(root, "heavy") };
  // Stands in for the machine's `heavy`: one turn at a time.
  writeFileSync(options.heavy, `#!/bin/sh\n[ "$1" = --status ] && exit\nexec flock -o "${root}/lock" "$@"\n`, { mode: 0o755 });
  return { root, repo, git, commit, options, sha: commit(jobs), marker: join(root, "marker") };
}

async function run(f, argv = [], extra = {}) {
  const output = [];
  const code = await runCi({
    ...f.options, argv, signal: new AbortController().signal, print: line => output.push(line),
    createExecutor: localExecutor(f.marker), sweepExecutor: async () => {}, ...extra,
  });
  return { code, output: output.join("\n") };
}
const resultOf = (f, sha = f.sha, suffix = "") => JSON.parse(readFileSync(join(f.options.stateDir, `${sha}${suffix}.json`), "utf8"));
const stepsOf = result => Object.fromEntries(result.steps.map(({ job, name, result }) => [`${job}/${name}`, result]));
const leftovers = f => ["runs"].flatMap(name => existsSync(join(f.options.cacheDir, name)) ? readdirSync(join(f.options.cacheDir, name)) : []);

test("a commit whose checks all pass exits 0 and leaves a result and its logs", async t => {
  const f = fixture(t, [job("a", [step("ok")])]);
  const { code, output } = await run(f);
  assert.equal(code, EXIT.passed);
  const result = resultOf(f);
  assert.equal(result.sha, f.sha);
  assert.equal(result.result, "passed");
  assert.ok(Date.parse(result.start) <= Date.parse(result.end));
  assert.ok(existsSync(result.steps.at(-1).log));
  assert.match(output, /Local CI full: PASSED/);
  assert.deepEqual(leftovers(f), []);
});

test("a failing step fails the run, and everything that does not need it still runs", async t => {
  const f = fixture(t, [job("a", [step("bad"), step("ok"), step("hang", { needs: ["bad"] })]), job("b", [step("ok")]), job("c", [step("ok")], { needs: ["a"] })]);
  const { code, output } = await run(f);
  assert.equal(code, EXIT.failed);
  assert.equal(resultOf(f).result, "failed");
  assert.deepEqual(stepsOf(resultOf(f)), {
    "Job install/install": "passed", "Job a/bad": "failed", "Job a/ok": "passed", "Job a/hang": "blocked", "Job b/ok": "passed", "Job c/ok": "blocked",
  });
  assert.equal(resultOf(f).steps.find(({ name }) => name === "bad").reason, "exit 7");
  assert.match(output, /Local CI full: FAILED/);
});

test("a step that cannot run here is NOT RUN and the run is not a pass", async t => {
  const f = fixture(t, [job("a", [step("ok"), step("bad", { notRun: "needs a Mac" })])]);
  const { code, output } = await run(f);
  assert.equal(code, EXIT.incomplete);
  assert.equal(resultOf(f).result, "incomplete");
  assert.equal(stepsOf(resultOf(f))["Job a/bad"], "not-run");
  assert.match(output, /NOT RUN on this machine, so unproven:\n- Job a \/ bad: needs a Mac/);
});

test("a job that cannot start fails the run", async t => {
  const f = fixture(t, [job("a", [step("ok")]), job("b", [step("ok")])]);
  const executor = localExecutor(f.marker);
  const { code } = await run(f, [], { createExecutor: async context => {
    const real = await executor(context);
    return { ...real, open: async opened => { if (opened.id === "a") throw new Error("no machine"); return real.open(opened); } };
  } });
  assert.equal(code, EXIT.failed);
  assert.deepEqual(stepsOf(resultOf(f)), { "Job install/install": "passed", "Job a/ok": "blocked", "Job b/ok": "passed" });
});

test("a step that hangs is killed and fails, and the machine is given back", async t => {
  const f = fixture(t, [job("a", [step("hang", { minutes: 0.01 }), step("ok")]), job("b", [step("ok")])]);
  assert.equal((await run(f)).code, EXIT.failed);
  assert.deepEqual(stepsOf(resultOf(f)), { "Job install/install": "passed", "Job a/hang": "failed", "Job a/ok": "blocked", "Job b/ok": "passed" });
  assert.match(resultOf(f).steps.find(({ name }) => name === "hang").reason, /still running after 0\.01 minutes/);
  assert.ok(existsSync(resultOf(f).steps.find(({ name }) => name === "hang").log), "how far it got");
  const [pid] = readFileSync(f.marker, "utf8").split("\n");
  assert.equal(existsSync(`/proc/${pid}`), false, "the hanging process");
  execFileSync("flock", ["--nonblock", join(f.root, "lock"), "true"]);
  assert.deepEqual(leftovers(f), []);
});

test("a failed installation blocks every other step", async t => {
  const f = fixture(t, [job("a", [step("ok")])]);
  writeFileSync(join(f.repo, "scripts/ci/steps.sh"), STEPS.replace("echo installed > installed.txt", "return 1"));
  const sha = f.commit([job("a", [step("ok")])]);
  assert.equal((await run(f)).code, EXIT.failed);
  assert.deepEqual(stepsOf(resultOf(f, sha)), { "Job install/install": "failed", "Job a/ok": "blocked" });
});

test("a dirty tree, an unknown commit and unknown arguments are refused without a result", async t => {
  const f = fixture(t, [job("a", [step("ok")])]);
  await assert.rejects(run(f, ["--quick"]), /Unknown option/);
  await assert.rejects(run(f, ["HEAD", "HEAD"]), /Usage/);
  await assert.rejects(run(f, ["no-such-commit"]), /Not a commit/);
  writeFileSync(join(f.repo, "untracked.txt"), "");
  await assert.rejects(run(f), /not clean[^]*untracked\.txt/);
  await assert.rejects(run(f, [f.sha]), /not clean/);
  assert.equal(existsSync(f.options.stateDir), false);
});

test("the named commit is tested with its own plan, not the one checked out", async t => {
  const f = fixture(t, [job("old", [step("ok")])]);
  f.commit([job("new", [step("bad")])]);
  assert.equal((await run(f, [f.sha])).code, EXIT.passed);
  assert.deepEqual(Object.keys(stepsOf(resultOf(f))), ["Job install/install", "Job old/ok"]);
});

test("--fast runs the fast steps without waiting for a turn and never writes the full result", async t => {
  const f = fixture(t, [job("a", [step("ok", { fast: true }), step("bad")]), job("b", [step("bad")])]);
  const holder = spawn("flock", [join(f.root, "lock"), "sh", "-c", "echo held; cat"], { stdio: ["pipe", "pipe", "inherit"] });
  t.after(() => holder.stdin.end());
  await once(holder.stdout, "data");
  assert.equal((await run(f, ["--fast"])).code, EXIT.passed);
  assert.deepEqual(Object.keys(stepsOf(resultOf(f, f.sha, ".fast"))), ["Job install/install", "Job a/ok"]);
  assert.equal(existsSync(join(f.options.stateDir, `${f.sha}.json`)), false);
});

test("a full run waits for its turn, and is refused where heavy is missing", async t => {
  const f = fixture(t, [job("a", [step("ok")])]);
  await assert.rejects(run(f, [], { heavy: join(f.root, "missing") }), /missing is not installed/);
  assert.equal(existsSync(f.options.stateDir), false);
  const holder = spawn("flock", [join(f.root, "lock"), "sh", "-c", "echo held; cat"], { stdio: ["pipe", "pipe", "inherit"] });
  await once(holder.stdout, "data");
  const printed = [];
  let waiting;
  const asked = new Promise(resolve => { waiting = resolve; });
  const running = run(f, [], { print: line => { printed.push(line); if (line.startsWith("Waiting for a turn")) waiting(); } });
  await asked;
  assert.ok(!printed.some(line => line.startsWith("Started")));
  holder.stdin.end();
  assert.equal((await running).code, EXIT.passed);
  assert.ok(printed.some(line => line.startsWith("Started")));
});

test("a newer result replaces the older one together with its logs", async t => {
  const f = fixture(t, [job("a", [step("ok")])]);
  await run(f);
  const first = resultOf(f).log;
  // This process is one run identity, so give the first run's logs another.
  const stale = join(f.options.stateDir, "logs", `${f.sha}.full.1-1`);
  mkdirSync(stale);
  mkdirSync(join(f.options.cacheDir, "runs/1-1"));
  writeFileSync(join(f.options.stateDir, `.${f.sha}.json.1-1`), "{");
  assert.equal(first.endsWith(ownRunId()), true);
  f.git("commit", "--quiet", "--allow-empty", "-m", "next");
  await run(f);
  assert.equal(existsSync(stale), false, "logs of a dead run");
  assert.equal(existsSync(join(f.options.stateDir, `.${f.sha}.json.1-1`)), false, "a staged result of a dead run");
  assert.deepEqual(leftovers(f), [], "the checkout of a dead run");
  assert.equal(existsSync(first), true, "logs that a result points to");
});

for (const [signal, status] of [["SIGINT", 130], ["SIGTERM", 143]]) {
  test(`${signal} ends the run with ${status}, no result and nothing left behind`, async t => {
    const f = fixture(t, [job("a", [step("ok")])]);
    await run(f);
    const earlier = readFileSync(join(f.options.stateDir, `${f.sha}.json`), "utf8");
    const sha = f.commit([job("a", [step("hang")])]);
    const driver = join(f.root, "driver.mjs");
    writeFileSync(driver, `
      const { main } = await import(${JSON.stringify(pathToFileURL(join(here, "run.mjs")).href)});
      const { localExecutor } = await import(${JSON.stringify(pathToFileURL(join(here, "local-executor.mjs")).href)});
      process.exitCode = await main({ ...${JSON.stringify(f.options)}, argv: [], createExecutor: localExecutor(${JSON.stringify(f.marker)}), sweepExecutor: async () => {} });
    `);
    const child = spawn(process.execPath, [driver], { stdio: ["ignore", "pipe", "pipe"] });
    const closed = once(child, "close");
    const output = [];
    for await (const line of createInterface({ input: child.stdout })) {
      output.push(line);
      if (line.startsWith("Started after")) child.kill(signal);
    }
    assert.deepEqual(await closed, [status, null]);
    assert.doesNotMatch(output.join("\n"), /Job a/, "a step cut short gets no verdict");
    assert.equal(existsSync(join(f.options.stateDir, `${sha}.json`)), false);
    assert.equal(readFileSync(join(f.options.stateDir, `${f.sha}.json`), "utf8"), earlier);
    assert.deepEqual(readdirSync(join(f.options.stateDir, "logs")).filter(name => name.startsWith(sha)), []);
    assert.deepEqual(leftovers(f), []);
    execFileSync("flock", ["--nonblock", join(f.root, "lock"), "true"]);
  });
}
