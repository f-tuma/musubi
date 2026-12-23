import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { ReferenceBootstrapError } from "./database-fixture.mjs";
import { parseArguments, validateManifest, caseIDs, selectCases, decodeJsonReport, decodeModuleReport, failedEntryResults, ConformanceError, runConformance } from "../../../scripts/sync-conformance.mjs";
const manifest = JSON.parse(await readFile(new URL("./manifest.v1.json", import.meta.url), "utf8"));
const rejects = (run, code) => assert.throws(run, error => error instanceof ConformanceError && error.code === code);
test("manifest binds exact mode expansion and every declared profile entry", () => {
  validateManifest(manifest);
  for (const mode of ["deterministic", "reference-db", "host-compat"]) assert.deepEqual(caseIDs(manifest.entries.filter(e => e.mode === mode)), manifest.modes[mode].requiredCaseIDs);
  const missing = structuredClone(manifest); missing.entries.splice(0, 1); rejects(() => validateManifest(missing), "invalid-profile-inventory");
  const dropped = structuredClone(manifest); dropped.entries.find(e => e.kind === "json").scenarios.pop(); rejects(() => validateManifest(dropped), "mode-inventory-mismatch");
  const duplicate = structuredClone(manifest); duplicate.entries.push(duplicate.entries[0]); rejects(() => validateManifest(duplicate), "invalid-manifest");
  const emptyProof = structuredClone(manifest), entry = emptyProof.entries.find(e => e.kind === "module");
  entry.requiredNodeCases = []; entry.requiredLogCases = []; entry.requiredCompletionMarkers = []; delete entry.supplemental;
  rejects(() => validateManifest(emptyProof), "missing-assertion-contract");
});
test("repository manifest lists every mode against the actual JSON corpora", async () => {
  // Production list mode validates the manifest and each JSON corpus inventory
  // without running cases; only the git identity port is replaced. The portable
  // installed candidate ships no host source, so the non-portable mode is listed
  // wherever that host checkout exists (the repository's own test run).
  const identify = async () => ({ source: { head: "0".repeat(40), tree: "0".repeat(40) } });
  const hostCheckout = existsSync(new URL("../../api/src/sync/behavior/", import.meta.url));
  for (const mode of Object.keys(manifest.modes).filter(mode => manifest.modes[mode].portable || hostCheckout)) {
    const report = await runConformance(parseArguments(["--mode", mode, "--list"]), { identify });
    assert.equal(report.status, "listed", mode);
    assert.deepEqual(report.inventory.requiredCaseIDs, manifest.modes[mode].requiredCaseIDs, mode);
  }
});
test("portable mode cannot silently select a host-only API file", () => {
  const wrong = structuredClone(manifest); wrong.entries.find(e => e.mode === "deterministic").file = "apps/api/src/sync/engine.test.ts";
  rejects(() => validateManifest(wrong), "portable-host-import");
  const selected = selectCases(manifest, parseArguments(["--mode", "deterministic", "--scenario", "json/google-update/fresh-reference-title-update"]));
  assert.deepEqual(selected.selectedIDs, ["json/google-update/fresh-reference-title-update"]); assert.ok(selected.required.length > 1);
  rejects(() => selectCases(manifest, { mode: "deterministic", scenario: "missing" }), "unknown-scenario");
});
test("JSON proof refuses dropped duplicate skipped and unconsumed inventory", () => {
  const entry = manifest.entries.find(e => e.suite === "google-update"), report = { schemaVersion: 1, suite: entry.suite, durationMs: 1,
    results: entry.scenarios.map(id => ({ id, status: "passed", durationMs: 1 })) };
  assert.equal(decodeJsonReport(JSON.stringify(report), entry).length, entry.scenarios.length);
  const missing = structuredClone(report); missing.results.pop(); rejects(() => decodeJsonReport(JSON.stringify(missing), entry), "incomplete-child-report");
  const duplicate = structuredClone(report); duplicate.results[1] = duplicate.results[0]; rejects(() => decodeJsonReport(JSON.stringify(duplicate), entry), "missing-skipped-child-case");
  const skip = structuredClone(report); skip.results[0].status = "skipped"; rejects(() => decodeJsonReport(JSON.stringify(skip), entry), "missing-skipped-child-case");
  rejects(() => decodeJsonReport("", entry), "invalid-child-report");
});
test("native Node results require a completed module and no skipped TODO or failed cases", () => {
  const entry = manifest.entries.find(e => e.kind === "module" && !e.supplemental), report = { schemaVersion: 1, kind: "sync-conformance-node-result", skipped: 0, todo: 0, failures: 0,
    cases: [{ name: `module-loaded:${entry.id}`, status: "passed", skipped: 0, todo: 0 }], supplemental: [],
    completionMarkers: entry.requiredCompletionMarkers ?? [], passedLogCases: entry.requiredLogCases ?? [] };
  decodeModuleReport(JSON.stringify(report), entry);
  rejects(() => decodeModuleReport(JSON.stringify(report), { ...entry, requiredNodeCases: ["omitted-required-node-case"] }), "missing-required-assertion");
  for (const key of ["skipped", "todo", "failures"]) { const invalid = structuredClone(report); invalid[key] = 1; rejects(() => decodeModuleReport(JSON.stringify(invalid), entry), "missing-skipped-child-case"); }
  const empty = structuredClone(report); empty.cases = []; rejects(() => decodeModuleReport(JSON.stringify(empty), entry), "missing-skipped-child-case");
});
test("paired reference proof cannot omit either foreign-identity or rights assertion", () => {
  const entry = manifest.entries.find(e => e.id === "db/reference/cross-account"), report = { schemaVersion: 1, kind: "sync-conformance-node-result", skipped: 0, todo: 0, failures: 0,
    cases: [{ name: `module-loaded:${entry.id}`, status: "passed", skipped: 0, todo: 0 }], supplemental: [{ schemaVersion: 1, suite: entry.supplemental.suite,
      results: entry.supplemental.caseIDs.map(id => ({ id, status: "passed" })) }] };
  decodeModuleReport(JSON.stringify(report), entry); report.supplemental[0].results.pop(); rejects(() => decodeModuleReport(JSON.stringify(report), entry), "missing-supplemental-proof");
});
test("CLI cannot confuse listing selection duplicate flags and an absent mode", () => {
  for (const args of [[], ["--mode", "deterministic", "--mode", "reference-db"], ["--mode", "deterministic", "--list", "--scenario", "x"], ["--mode", "unknown"]]) rejects(() => parseArguments(args), "invalid-arguments");
});

test("every module rejects a loaded sentinel without its actual assertion evidence", () => {
  for (const entry of manifest.entries.filter(e => e.kind === "module")) {
    const sentinel = { schemaVersion: 1, kind: "sync-conformance-node-result", skipped: 0, todo: 0, failures: 0,
      cases: [{ name: `module-loaded:${entry.id}`, status: "passed", skipped: 0, todo: 0 }], supplemental: [], passedLogCases: [], completionMarkers: [] };
    assert.throws(() => decodeModuleReport(JSON.stringify(sentinel), entry), error => error instanceof ConformanceError &&
      ["missing-required-assertion", "missing-supplemental-proof"].includes(error.code), entry.id);
  }
});
test("expanded causal cases and external packaging names are required individually", () => {
  for (const id of ["unit/sync-runtime/task-causal", "unit/alpha-packaging"]) {
    const entry = manifest.entries.find(e => e.id === id);
    assert.equal(entry.requiredNodeCases.length, id.endsWith("task-causal") ? 48 : 12);
    const report = { schemaVersion: 1, kind: "sync-conformance-node-result", skipped: 0, todo: 0, failures: 0,
      cases: [...entry.requiredNodeCases.map(name => ({ name, status: "passed", skipped: 0, todo: 0 })),
        { name: `module-loaded:${entry.id}`, status: "passed", skipped: 0, todo: 0 }], supplemental: [], passedLogCases: [], completionMarkers: [] };
    decodeModuleReport(JSON.stringify(report), entry); report.cases.splice(0, 1);
    rejects(() => decodeModuleReport(JSON.stringify(report), entry), "missing-required-assertion");
  }
});
test("an omitted side-effect imported runtime test module cannot satisfy index registration", () => {
  const entry = manifest.entries.find(e => e.id === "unit/sync-runtime/index"), group = entry.importedNodeCaseGroups[0];
  assert.equal(entry.importedNodeCaseGroups.length, 6); assert.equal(entry.requiredNodeCases.length, 131);
  const report = { schemaVersion: 1, kind: "sync-conformance-node-result", skipped: 0, todo: 0, failures: 0,
    cases: [...entry.requiredNodeCases.map(name => ({ name, status: "passed", skipped: 0, todo: 0 })),
      { name: `module-loaded:${entry.id}`, status: "passed", skipped: 0, todo: 0 }], supplemental: [], passedLogCases: [], completionMarkers: [] };
  decodeModuleReport(JSON.stringify(report), entry); report.cases = report.cases.filter(c => !group.caseNames.includes(c.name));
  rejects(() => decodeModuleReport(JSON.stringify(report), entry), "missing-required-assertion");
});
test("every source-expanded loop assertion is required even in a module with other literal tests", () => {
  for (const entry of manifest.entries.filter(e => e.sourceExpandedNodeCases?.length)) {
    const report = { schemaVersion: 1, kind: "sync-conformance-node-result", skipped: 0, todo: 0, failures: 0,
      cases: [...entry.requiredNodeCases.map(name => ({ name, status: "passed", skipped: 0, todo: 0 })),
        { name: `module-loaded:${entry.id}`, status: "passed", skipped: 0, todo: 0 }], supplemental: [], passedLogCases: [], completionMarkers: [] };
    decodeModuleReport(JSON.stringify(report), entry);
    report.cases = report.cases.filter(c => c.name !== entry.sourceExpandedNodeCases[0]);
    rejects(() => decodeModuleReport(JSON.stringify(report), entry), "missing-required-assertion");
  }
});

test("failed bootstrap reconciliation evidence survives serialization after temporary files are removed", () => {
  const entry = manifest.entries.find(e => e.mode === "reference-db"), evidence = { kind: "outer-bootstrap-cleanup", name: "reference_c10_outer_" + "a".repeat(32),
    issuerGone: true, sessionsZero: true, plainDrop: true, absent: true, reconciled: true };
  const result = failedEntryResults(entry, new ReferenceBootstrapError(evidence), 1)[0];
  assert.equal(result.status, "failed"); assert.equal(result.errorCode, "db-bootstrap-allocation-failed");
  assert.deepEqual(result.cleanup, { required: true, completed: false }); assert.deepEqual(JSON.parse(JSON.stringify(result)).cleanupEvidence, evidence);
});
test("runner keeps only an allowlisted child termination reason and no child output", async () => {
  const conformance = await import("../../../scripts/sync-conformance.mjs"), common = await import("../../../scripts/sync-alpha-common.mjs");
  assert.deepEqual([...conformance.TERMINATION_REASONS].sort(), [...common.TERMINATION_REASONS].sort());
  const entry = manifest.entries.find(e => e.mode === "deterministic" && e.kind === "module" && e.portable !== false && !e.file.startsWith("apps/api/"));
  const identify = async () => ({ source: { head: "0".repeat(40), tree: "0".repeat(40) } });
  for (const [terminationReason, expected] of [["timeout", "timeout"], ["output-overflow", "output-overflow"], ["descendants-survived", "descendants-survived"],
    ["start-failed", "start-failed"], ["postgresql://owner:hunter2@host/db", undefined], [undefined, undefined]]) {
    const run = async () => ({ exitCode: null, stdout: "STDOUT-SECRET", stderr: "STDERR-SECRET hunter2", groupReaped: true, ...(terminationReason ? { terminationReason } : {}) });
    const report = await runConformance(parseArguments(["--mode", "deterministic", "--scenario", entry.id]), { identify, run });
    assert.equal(report.status, "failed"); assert.equal(report.results.length, 1);
    const [result] = report.results; assert.equal(result.errorCode, "child-exit-failed"); assert.equal(result.terminationReason, expected);
    assert.equal(Object.hasOwn(result, "terminationReason"), expected !== undefined); assert.doesNotMatch(JSON.stringify(report), /SECRET|hunter2/);
  }
  const fail = new ConformanceError("child-exit-failed"); fail.terminationReason = "timeout";
  assert.equal(failedEntryResults(entry, fail, 1)[0].terminationReason, "timeout");
  const forged = new ConformanceError("child-exit-failed"); forged.terminationReason = "free text";
  assert.equal(Object.hasOwn(failedEntryResults(entry, forged, 1)[0], "terminationReason"), false);
});
test("a failed child keeps its real exit code in the receipt and its redacted output in a file beside it", async () => {
  const { mkdtemp, rm, readdir } = await import("node:fs/promises"), { tmpdir } = await import("node:os"), { join } = await import("node:path");
  const { redactChildOutput } = await import("./redact.mjs");
  const entry = manifest.entries.find(e => e.mode === "deterministic" && e.kind === "module" && e.portable !== false && !e.file.startsWith("apps/api/"));
  const identify = async () => ({ source: { head: "0".repeat(40), tree: "0".repeat(40) } });
  const url = "postgresql://owner:hunter2@127.0.0.1:5432/reference_c10_x", key = "k".repeat(64), directory = await mkdtemp(join(tmpdir(), "conformance-output-"));
  const saved = { REFERENCE_DATABASE_URL: process.env.REFERENCE_DATABASE_URL, REFERENCE_CREDENTIAL_KEY: process.env.REFERENCE_CREDENTIAL_KEY };
  process.env.REFERENCE_DATABASE_URL = url; process.env.REFERENCE_CREDENTIAL_KEY = key;
  try {
    const report = join(directory, "receipt.json");
    const run = async () => ({ exitCode: 3, groupReaped: true, stdout: JSON.stringify({ cases: [{ name: "case", status: "failed", error: `AssertionError: connect ${url} with ${key}` }] }),
      stderr: "password hunter2 for postgres://other:secret-pass@db/x" });
    const result = await runConformance(parseArguments(["--mode", "deterministic", "--scenario", entry.id, "--report", report]), { identify, run });
    const [failed] = result.results; assert.equal(failed.exitCode, 3); assert.equal(failed.errorCode, "child-exit-failed");
    assert.doesNotMatch(JSON.stringify(result), /hunter2|secret-pass|postgres|kkkk|AssertionError/);
    assert.deepEqual(await readdir(`${report}.output`), [failed.output]);
    const output = await readFile(join(`${report}.output`, failed.output), "utf8");
    assert.match(output, /exitCode: 3/); assert.match(output, /AssertionError: connect \[REFERENCE_DATABASE_URL\] with \[REFERENCE_CREDENTIAL_KEY\]/);
    assert.doesNotMatch(output, /hunter2|secret-pass|kkkk|postgres(ql)?:\/\//);
  } finally {
    for (const [name, value] of Object.entries(saved)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    await rm(directory, { recursive: true, force: true });
  }
  assert.equal(redactChildOutput("a postgresql://u:p4ss@h/d b", [{}]), "a [database-url] b");
  const fail = new ConformanceError("child-exit-failed"); fail.exitCode = 1; assert.equal(failedEntryResults(entry, fail, 1)[0].exitCode, 1);
  const forged = new ConformanceError("child-exit-failed"); forged.exitCode = "1; drop"; assert.equal(failedEntryResults(entry, forged, 1)[0].exitCode, null);
});
test("child output loses every printed form of a secret", async () => {
  const { redactChildOutput } = await import("./redact.mjs");
  const { inspect } = await import("node:util");
  // The gate's own password is "postgres": another URL's secret must still go.
  const gate = { DATABASE_URL: "postgres://postgres:postgres@127.0.0.1:5432/musubi" };
  for (const other of ["postgresql://admin:other-secret@h/d", "postgres://other:secret-pass@db/x"])
    assert.doesNotMatch(redactChildOutput(`connect ${other} failed`, [gate]), /other-secret|secret-pass|:\/\//, other);
  // A password with a quote or backslash, printed inside JSON, once and twice.
  const quoted = 'pa"ss\\wd', env = { REFERENCE_DATABASE_URL: `postgres://u:${encodeURIComponent(quoted)}@h/d` };
  for (const printed of [quoted, JSON.stringify({ quoted }), JSON.stringify(JSON.stringify({ quoted }))])
    assert.doesNotMatch(redactChildOutput(`x ${printed} y`, [env]), /pa\\*"ss|ss\\+wd/, printed);
  // A password given as ?password=, printed on its own.
  assert.equal(redactChildOutput("auth with q-secret-1 failed", [{ DATABASE_URL: "postgres://u@h/d?password=q-secret-1" }]), "auth with [password] failed");
  // A malformed % in a password still redacts the raw value.
  assert.equal(redactChildOutput("bad %zz-pass", [{ DATABASE_URL: "postgres://u:%zz-pass@h/d" }]), "bad [password]");
  // The credential key as lower and upper case hex, base64, base64url and an inspected Buffer.
  const key = "0123456789abcdef".repeat(4), bytes = Buffer.from(key, "hex"), keyEnv = { REFERENCE_CREDENTIAL_KEY: key };
  for (const printed of [key, key.toUpperCase(), bytes.toString("base64"), bytes.toString("base64url"), inspect(bytes), inspect(Buffer.concat([bytes, bytes, bytes]))]) {
    const output = redactChildOutput(`key=${printed};`, [keyEnv]);
    assert.doesNotMatch(output, /0123|89ab|cdef|01 23|ASNF/i, printed); assert.match(output, /^key=\[(REFERENCE_CREDENTIAL_KEY|buffer)\];$/, output);
  }
});
test("a secret on the cut is redacted before the cut, in the reporter and the runner", async () => {
  const { redactChildOutput } = await import("./redact.mjs"), { default: report } = await import("./node-reporter.mjs");
  const { inspect } = await import("node:util"), { mkdtemp, rm, readdir } = await import("node:fs/promises"), { tmpdir } = await import("node:os"), { join } = await import("node:path");
  const password = 'p4"ss\\word', url = `postgresql://owner:${encodeURIComponent(password)}@127.0.0.1:5432/reference_c10_x`, key = "0123456789abcdef".repeat(4), bytes = Buffer.from(key, "hex");
  const env = { REFERENCE_DATABASE_URL: url, REFERENCE_CREDENTIAL_KEY: key };
  const json = text => JSON.stringify(text).slice(1, -1);
  const forms = [url, json(url), json(json(url)), encodeURIComponent(url), password, json(password), json(json(password)), encodeURIComponent(password),
    key, key.toUpperCase(), bytes.toString("base64"), bytes.toString("base64url"), inspect(bytes)];
  // What is left once the padding is gone: labels, perhaps cut, and nothing else.
  const onlyLabels = (text, form) => assert.match(text.replace(/[xy\n]+/g, ""), /^(?:\[[A-Za-z_-]*\]?)*$/, `${form}: ${text.slice(-120)}`);
  const saved = Object.fromEntries(Object.keys(env).map(name => [name, process.env[name]]));
  Object.assign(process.env, env);
  const directory = await mkdtemp(join(tmpdir(), "conformance-cut-"));
  try {
    for (const form of forms) for (const offset of [1, 2, Math.floor(form.length / 2), form.length - 1]) {
      // The reporter: the form crosses the 64 000 character bound, split over two writes.
      const at = 64_000 - offset, text = "x".repeat(at) + form + "y".repeat(200);
      async function* events() { yield { type: "test:stdout", data: { message: text.slice(0, 64_000) } }; yield { type: "test:stdout", data: { message: text.slice(64_000) } }; }
      let line = ""; for await (const chunk of report(events())) line += chunk;
      const value = JSON.parse(line); assert.ok(value.stdout.length <= 64_000); onlyLabels(value.stdout, form);
      // A failure message that crosses the 8 000 character error bound.
      async function* failing() { yield { type: "test:fail", data: { name: "case", details: { error: new Error("x".repeat(8_000 - offset) + form) } } }; }
      line = ""; for await (const chunk of report(failing())) line += chunk;
      onlyLabels(JSON.parse(line).cases[0].error.replace(/^Error: /, "").split("\n    at ")[0], form);
      // The runner: a child stopped while it printed the form leaves only part of it.
      onlyLabels(redactChildOutput("x".repeat(100) + form.slice(0, form.length - offset), [env], { complete: false }), form);
      onlyLabels(redactChildOutput("x".repeat(100) + form + "y".repeat(offset), [env], { complete: false }), form);
    }
    // Through the runner's file, for a child that ran out of output room.
    const entry = manifest.entries.find(e => e.mode === "deterministic" && e.kind === "module" && e.portable !== false && !e.file.startsWith("apps/api/"));
    const receipt = join(directory, "receipt.json"), identify = async () => ({ source: { head: "0".repeat(40), tree: "0".repeat(40) } });
    const run = async () => ({ exitCode: null, groupReaped: true, terminationReason: "output-overflow", stdout: "x".repeat(10) + url.slice(0, -3), stderr: "x" + key.slice(0, 40) });
    const result = await runConformance(parseArguments(["--mode", "deterministic", "--scenario", entry.id, "--report", receipt]), { identify, run });
    const output = await readFile(join(`${receipt}.output`, (await readdir(`${receipt}.output`))[0]), "utf8");
    assert.equal(result.results[0].terminationReason, "output-overflow"); assert.match(output, /terminationReason: output-overflow/);
    assert.doesNotMatch(output, /owner|p4|0123|cdef|postgres/i, output);
    // A child killed from outside (no exit code, no reason) mid-password, and
    // a non-ASCII password printed whole: neither leaves a fragment.
    const accented = "Žluťoučký-kůň-heslo", killed = join(directory, "killed.json");
    process.env.REFERENCE_DATABASE_URL = `postgresql://owner:${encodeURIComponent(accented)}@127.0.0.1:5432/reference_c10_x`;
    const killedRun = async () => ({ exitCode: null, groupReaped: true, stdout: "x".repeat(10) + password.slice(0, -2), stderr: `y ${accented.slice(0, -3)}` });
    await runConformance(parseArguments(["--mode", "deterministic", "--scenario", entry.id, "--report", killed]), { identify, run: killedRun });
    const killedOutput = await readFile(join(`${killed}.output`, (await readdir(`${killed}.output`))[0]), "utf8");
    assert.doesNotMatch(killedOutput, /p4|Žluť|heslo/, killedOutput);
    assert.equal(redactChildOutput(`a ${accented} b`, [{ DATABASE_URL: process.env.REFERENCE_DATABASE_URL }]), "a [password] b");
  } finally {
    for (const [name, value] of Object.entries(saved)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    await rm(directory, { recursive: true, force: true });
  }
});
test("the node reporter keeps why a case failed, bounded, for the output file", async () => {
  const { default: report } = await import("./node-reporter.mjs");
  async function* events() {
    yield { type: "test:fail", data: { name: "case", details: { error: Object.assign(new Error("test failed"), { cause: new Error("expected 0 sessions, got 1") }) } } };
    yield { type: "test:stderr", data: { message: "warning: slow\n" } }; yield { type: "test:stdout", data: { message: "x".repeat(70_000) } };
  }
  let line = ""; for await (const chunk of report(events())) line += chunk;
  const value = JSON.parse(line);
  assert.equal(value.failures, 1); assert.match(value.cases[0].error, /expected 0 sessions, got 1/);
  assert.equal(value.stderr, "warning: slow\n"); assert.ok(value.stdout.length + value.stderr.length <= 64_000);
  // Errors share the bound with the output: 201 long failures stay within it.
  async function* many() { for (let i = 0; i < 201; i++) yield { type: "test:fail", data: { name: `case ${i}`, details: { error: new Error("e".repeat(9_000)) } } }; yield { type: "test:stdout", data: { message: "x".repeat(70_000) } }; }
  let big = ""; for await (const chunk of report(many())) big += chunk;
  const bounded = JSON.parse(big), errors = bounded.cases.map(c => c.error);
  assert.equal(bounded.failures, 201); assert.ok(errors.every(Boolean)); assert.match(errors.at(-1), /diagnostic limit reached/);
  assert.ok(errors.filter(e => !/limit reached/.test(e)).join("").length + bounded.stdout.length + bounded.stderr.length <= 64_000);
});
