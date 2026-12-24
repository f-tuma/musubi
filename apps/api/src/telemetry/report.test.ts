// What a self-hosted server may send to the Musubi project, and when. Nothing
// outside the closed form passes on either side, and only a published image in
// production with telemetry on ever makes a request.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { StructuredLogger } from "@musubi/config/logger";
import { countErrors } from "./errors";
import { ARCHITECTURES, ERROR_CODES, ERROR_RANGES, FEATURES, parseReport, PROVIDERS, rangeOf, SIZE_RANGES, type TelemetryReport } from "./report";

process.env.DATABASE_URL ??= "postgres://user:pass@localhost:5432/test";
process.env.ENVIRONMENT ??= "test";
process.env.BETTER_AUTH_URL ??= "http://localhost:7531";

const root = fileURLToPath(new URL("../../../../", import.meta.url));
const read = (path: string) => readFileSync(join(root, path), "utf8");
const HOUR = 3600_000, DAY = 24 * HOUR;
const facts = { people: "0-9", calendars: "0-49", events: "0-999", providers: ["google"], features: ["tasks"] } satisfies Partial<TelemetryReport>;
const good: TelemetryReport = { format: 1, id: "0123456789abcdef0123456789abcdef", version: "0.2.26", arch: "x64", ...facts, errors: { "sync.push.failed": "1-9" } };

function closedForm() {
  assert.deepEqual(parseReport(good), good);
  for (const field of Object.keys(good)) {
    const { [field as keyof typeof good]: _left, ...rest } = good;
    assert.equal(parseReport(rest), null, `without ${field}`);
  }
  // A name, address, host, number or free text fits in no field, and no field can be added.
  const secrets = ["Ann Example", "ann@example.test", "calendar.example.com", "192.0.2.7", "2001:db8::1", "Dentist at 5", "7", "", "https://x.example/a?b"];
  for (const secret of secrets) {
    for (const field of Object.keys(good)) {
      for (const value of [secret, [secret], { [secret]: "1-9" }, { "sync.push.failed": secret }]) {
        assert.equal(parseReport({ ...good, [field]: value }), null, `${field}: ${JSON.stringify(value)}`);
      }
    }
    assert.equal(parseReport({ ...good, [secret]: secret }), null);
  }
  for (const added of ["host", "server_name", "ip", "url", "email", "error", "timestamp", "toString", "constructor"]) {
    assert.equal(parseReport({ ...good, [added]: "x" }), null, added);
  }
  for (const change of [{ format: 2 }, { people: 7 }, { people: "1" }, { id: "f".repeat(33) }, { id: "F".repeat(32) }, { version: "0.2.26-ann" }, { version: "0.2.26\n" },
    { version: "0.2.99999" }, { providers: ["google", "google"] }, { features: ["tasks", "tasks"] }, { errors: { "sync.push.failed": 3 } }]) {
    assert.equal(parseReport({ ...good, ...change }), null, JSON.stringify(change));
  }
  for (const value of [null, undefined, [], [good], "x", 1]) assert.equal(parseReport(value), null);
}

function ranges() {
  // One person and nine people are the same, and so is a server with nobody.
  for (const people of [0, 1, 2, 9]) assert.equal(rangeOf(SIZE_RANGES.people, people), "0-9");
  assert.equal(rangeOf(SIZE_RANGES.people, 10), "10-49");
  assert.equal(rangeOf(SIZE_RANGES.people, 1e9), "1000+");
  for (const [name, list] of Object.entries(SIZE_RANGES)) {
    const [lowest, next] = Object.values(list) as number[];
    assert.ok(lowest === 0 && next! >= 10, `the lowest range of ${name} hides a small server`);
    // Names say what the numbers do.
    for (const [text, least] of Object.entries(list)) assert.equal(Number(/^\d+/.exec(text)![0]), least);
  }
  assert.throws(() => rangeOf(ERROR_RANGES, 0));
}

function errorCodes() {
  const logger = new StructuredLogger("error");
  const passedOn: string[] = [];
  logger.sink = (_level, message) => { passedOn.push(message); };
  const take = countErrors(logger);
  const write = process.stderr.write;
  process.stderr.write = () => true;
  try {
    for (let i = 0; i < 12; i++) logger.error("sync.push.failed", { error: new Error("ann@example.test"), userId: "ann" });
    logger.error("sync.work.failed", { reason: "deadline" });
    logger.error("sync.work.failed", { reason: "ann@example.test" });
    logger.error("sync.work.failed", { reason: { toString() { throw new Error("must not be read"); } } });
    logger.error("ann@example.test signed in");
    logger.error("toString");
    logger.error("http.request.completed", { status: 500 });
    logger.warn("sync.push.failed");
  } finally { process.stderr.write = write; }
  assert.deepEqual(take(), { "sync.push.failed": "10-99", "sync.work.failed/deadline": "1-9", other: "1-9" });
  assert.deepEqual(take(), {}, "each count goes into one report");
  assert.equal(passedOn.length, 18, "the operator's own error tracking still gets every record");

  // Every error record the API can write is on the list, so `other` stays rare.
  const sources = execFileSync("git", ["ls-files", "apps/api/src", "packages"], { cwd: root, encoding: "utf8" }).split("\n")
    .filter(path => /\/src\/.*\.ts$/.test(path) && !/test|behavior|telemetry\/receiver/.test(path));
  const written = sources.flatMap(path => [...read(path).matchAll(/logger\.error\(\s*(?:"([^"]+)"|([^)\s]*))/g)].map(([, name, other]) => ({ path, name, other })));
  assert.ok(written.length > 20, "the search still finds the records");
  // Better Auth's own logger, which does not write to this log.
  const OTHER_LOGGER = "packages/auth/src/lib/account-ownership.ts";
  // A repeat of another record, and two that end a process before it could send a report.
  const NOT_COUNTED = ["http.request.completed", "server.start_failed", "database.migration.blocked"];
  for (const { path, name, other } of written) {
    if (path === OTHER_LOGGER) continue;
    assert.ok(name, `${path}: the name of an error record must be a literal, not ${other}`);
    assert.ok(NOT_COUNTED.includes(name) || ERROR_CODES.some(code => code === name || code.startsWith(`${name}/`)), `${path}: add ${name} to ERROR_CODES`);
  }
}

async function dates() {
  const { nextReportAt } = await import("./send");
  const first = Date.parse("2026-12-24T15:00:00Z");
  for (const random of [0, 0.5, 0.999999]) {
    const due = nextReportAt(first, first, null, () => random);
    assert.ok(due >= first + DAY, "not before 24 hours after the first start");
    assert.ok(due < Date.parse("2026-12-26T00:00:00Z"));
    // Then once in each UTC day, at any time of it, however often the API restarts.
    const next = nextReportAt(due + 1, first, due, () => random);
    assert.equal(new Date(next).toISOString().slice(0, 10), "2026-12-26");
    assert.equal(nextReportAt(due + 1, first, due, () => random), next);
  }
  // Off for a month: the next one is due today, and nothing is made up for.
  const late = Date.parse("2027-02-01T12:00:00Z");
  assert.equal(nextReportAt(late, first, first + 2 * DAY, () => 0), late);
}

async function marker() {
  const { isPublishedImage } = await import("./send");
  assert.equal(isPublishedImage(), false, "a checkout is not a published image");
  const directory = mkdtempSync(join(tmpdir(), "musubi-telemetry-"));
  try {
    const file = join(directory, "PUBLISHED_IMAGE");
    for (const [text, published] of [["frgtndev/musubi\n", true], ["", false], ["true", false], ["someone/fork", false]] as const) {
      writeFileSync(file, text);
      assert.equal(isPublishedImage(pathToFileURL(file)), published, text);
    }
  } finally { rmSync(directory, { recursive: true }); }

  // Only the publishing workflow asks for the marker, and only for the API image.
  const users = execFileSync("git", ["grep", "-l", "MUSUBI_PUBLISHED_IMAGE"], { cwd: root, encoding: "utf8" }).trim().split("\n");
  assert.deepEqual(users.filter(path => !path.endsWith(".test.ts") && !/^docs\/|^packages\/docs\//.test(path)).sort(), [".github/workflows/docker-publish.yml", "apps/api/Dockerfile"]);
  assert.match(read(".github/workflows/docker-publish.yml"), /build-args: \$\{\{ matrix\.image\.scope == 'api' && 'MUSUBI_PUBLISHED_IMAGE=true' \|\| '' \}\}/);
  assert.match(read("apps/api/Dockerfile"), /ARG MUSUBI_PUBLISHED_IMAGE=\n/);
}

/** Off in every way: no timer, no database read, no request, no counting. */
async function off() {
  const { startTelemetry } = await import("./send");
  const { logger } = await import("@musubi/config");
  const lines: { level: string; message: string; fields: Record<string, unknown> }[] = [];
  const sink = (level: string, message: string, fields: Record<string, unknown>) => { lines.push({ level, message, fields }); };
  logger.sink = sink;
  const realFetch = globalThis.fetch;
  const never = () => { throw new Error("must not run"); };
  globalThis.fetch = never as typeof fetch;
  const write = process.stderr.write;
  process.stderr.write = () => true;
  try {
    const on = { setting: { on: true }, environment: "prod", published: true, after: never, facts: never };
    await startTelemetry({ ...on, setting: { on: false } });
    await startTelemetry({ ...on, environment: "dev" });
    await startTelemetry({ ...on, environment: "test" });
    await startTelemetry({ ...on, published: false });
    await startTelemetry(); // as it runs here
    assert.equal(lines.length, 0);
    await startTelemetry({ ...on, setting: { on: false, invalid: "MUSUBI_TELEMETRY" } });
    assert.deepEqual(lines.map(({ level, message, fields }) => [level, message, fields.variable]), [["warn", "telemetry.invalid_setting", "MUSUBI_TELEMETRY"]]);
    assert.equal(logger.sink, sink, "errors are not counted either");
  } finally {
    process.stderr.write = write;
    globalThis.fetch = realFetch;
    logger.sink = undefined;
  }
}

async function network() {
  const { buildReport, postReport, TELEMETRY_URL } = await import("./send");
  assert.equal(new URL(TELEMETRY_URL).protocol, "https:");
  const requests: { headers: Record<string, unknown>; body: string }[] = [];
  let answer: (response: import("node:http").ServerResponse) => void = response => { response.writeHead(204).end(); };
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", chunk => { body += chunk; });
    request.on("end", () => { requests.push({ headers: request.headers, body }); answer(response); });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/report`;
  try {
    const report = await buildReport({}, async () => facts);
    assert.notEqual((await buildReport({}, async () => facts)).id, report.id, "every report has a new id");
    assert.equal(await postReport(url, report), "accepted");
    assert.deepEqual(parseReport(JSON.parse(requests[0]!.body)), report);
    // The request says nothing about the server that the report does not.
    assert.deepEqual(Object.keys(requests[0]!.headers).sort(), ["accept", "accept-encoding", "accept-language", "connection", "content-length", "content-type", "host", "sec-fetch-mode", "user-agent"]);
    assert.equal(requests[0]!.headers["user-agent"], "musubi-telemetry");

    for (const [status, result] of [[400, "refused"], [404, "refused"], [429, "failed"], [503, "failed"], [302, "failed"]] as const) {
      answer = (response) => { response.writeHead(status, status === 302 ? { location: url } : {}).end(); };
      const before = requests.length;
      assert.equal(await postReport(url, report), result, String(status));
      assert.equal(requests.length, before + 1, "a redirect is not followed");
    }
    // What does not fit the form never becomes a request.
    await assert.rejects(buildReport({}, async () => ({ ...facts, people: "1" }) as never));
    await assert.rejects(buildReport({}, async () => ({ ...facts, host: "calendar.example.com" }) as never));
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
  // No server there, and no such name, as without internet access.
  assert.equal(await postReport(url, good), "failed");
  assert.equal(await postReport("https://telemetry.invalid/v1/report", good), "failed");
}

/** The documentation, which the start of the API links to, names every value. */
function documentation() {
  const page = read("packages/docs/src/content/docs/operations/telemetry.mdx");
  const values = [...ARCHITECTURES, ...PROVIDERS, ...FEATURES, ...ERROR_CODES.map(code => code.replace(/^sync\.work\.failed\//, "")), ...Object.keys(ERROR_RANGES), ...Object.values(SIZE_RANGES).flatMap(list => Object.keys(list))];
  for (const value of values) assert.ok(page.includes(`\`${value}\``), `telemetry.mdx does not list ${value}`);
  for (const field of Object.keys(good)) assert.ok(page.includes(`| \`${field}\` |`), `telemetry.mdx does not explain ${field}`);
  const example = JSON.parse(/```json\n([\s\S]*?)```/.exec(page)![1]!);
  assert.deepEqual(parseReport(example), example, "the example is a real report");
  for (const file of [".env.example", "docker-compose.yml", "docker-compose.api.yml", "docker-compose.dokploy.yml", "packages/docs/src/content/docs/guides/self-hosting.mdx", "packages/docs/src/content/docs/reference/environment.mdx"]) {
    assert.match(read(file), /MUSUBI_TELEMETRY/, file);
  }
}

async function main() {
  closedForm();
  ranges();
  errorCodes();
  await dates();
  await marker();
  await off();
  await network();
  documentation();
  console.log("telemetry report: PASS");
}

void main().catch((error) => { console.error(error); process.exitCode = 1; });
