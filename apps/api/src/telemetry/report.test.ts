// What a self-hosted server may send to the Musubi project, and when. Nothing
// outside the closed form passes on either side, and only a published image in
// production with telemetry on ever makes a request.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { StructuredLogger } from "@musubi/config/logger";
import { stopHere } from "../stop_signal.fixture";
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
  // A repeat of another record, and three that end a process before it could send a report.
  const NOT_COUNTED = ["http.request.completed", "server.start_failed", "server.stop_failed", "database.migration.blocked"];
  for (const { path, name, other } of written) {
    if (path === OTHER_LOGGER) continue;
    assert.ok(name, `${path}: the name of an error record must be a literal, not ${other}`);
    assert.ok(NOT_COUNTED.includes(name) || ERROR_CODES.some(code => code === name || code.startsWith(`${name}/`)), `${path}: add ${name} to ERROR_CODES`);
  }
}

async function dates() {
  const { allowedFrom } = await import("./send");
  const first = Date.parse("2026-12-24T15:00:00Z");
  assert.equal(allowedFrom(first, first, null), first + DAY, "not before 24 hours after the first start");
  // Then once in each UTC day, however often the API restarts.
  assert.equal(new Date(allowedFrom(first + DAY + 1, first, first + DAY)).toISOString(), "2026-12-26T00:00:00.000Z");
  // Off for a month: the next one may go today, and nothing is made up for.
  const late = Date.parse("2027-02-01T12:00:00Z");
  assert.equal(allowedFrom(late, first, first + 2 * DAY), late);
}

/** A small generator with a seed, so that a failure can be repeated. */
function seeded(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let mixed = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
}

/** Runs `run` without the network and the log lines of the reports. */
async function withoutNetwork(request: () => void, run: () => Promise<void>) {
  const { logger } = await import("@musubi/config");
  const realFetch = globalThis.fetch, write = process.stdout.write, sink = logger.sink;
  globalThis.fetch = (async () => { request(); return new Response(null, { status: 503 }); }) as typeof fetch;
  process.stdout.write = () => true;
  try { await run(); }
  finally { globalThis.fetch = realFetch; process.stdout.write = write; logger.sink = sink; }
}

/** A database row for each name, as `dispatch_cursors` keeps them. */
function storedCursors(start?: Date, report?: Date) {
  const rows = new Map<string, Date>();
  if (start) rows.set("telemetry-first-start", start);
  if (report) rows.set("telemetry-last-report", report);
  return { rows, read: async (name: string) => rows.get(name) ?? null, write: async (name: string, at: Date) => { rows.set(name, at); } };
}

/** At most one request a day for any stored moments, any jumps of the clock and any restarts. */
async function anyClock() {
  const { startTelemetry } = await import("./send");
  const utcDay = (moment: number) => Math.floor(moment / DAY);
  let requests: { passed: number; clock: number; run: number }[] = [];
  let passed = 0, offset = 0, runs = 0;
  await withoutNetwork(() => { requests.push({ passed, clock: passed + offset, run: runs }); }, async () => {
    for (let seed = 1; seed <= 400; seed++) {
      const random = seeded(seed), what = `seed ${seed}`;
      const jump = () => (random() - 0.5) * 2 * [1000, HOUR, DAY, 30 * DAY, 4000 * DAY][Math.floor(random() * 5)]!;
      const moment = () => random() < 0.1 ? new Date(NaN) : new Date(Date.parse("2026-12-24T12:00:00Z") + jump());
      [requests, passed, offset, runs] = [[], 0, Date.parse("2026-12-24T12:00:00Z"), 0];
      const steady = seed % 4 === 0;
      const cursors = storedCursors(random() < 0.7 ? moment() : undefined, random() < 0.7 ? moment() : undefined);
      let timers: { at: number; run: () => Promise<void> }[] = [], begun = 0, wakes = 0, jumps = 0;
      const start = async () => {
        [timers, begun] = [[], passed];
        runs++;
        await startTelemetry({ setting: { on: true }, environment: "prod", published: true, url: "http://telemetry.test/", random, cursors, facts: async () => facts,
          now: () => Math.floor(passed + offset), uptime: () => passed,
          after: (delay, run) => {
            assert.ok(delay >= 0 && delay <= HOUR, `${what}: a wait of ${delay} ms`);
            timers.push({ at: passed + delay, run });
          } });
      };
      await start();
      while (passed < 12 * DAY) {
        assert.equal(timers.length, 1, `${what}: one timer at a time`);
        const timer = timers.pop()!;
        passed = Math.max(passed, timer.at + random() * 20);
        if (!steady && random() < 0.05) { offset += jump(); jumps++; }
        wakes++;
        await timer.run();
        if (!steady && random() < 0.02) { if (random() < 0.5) offset += jump(); await start(); }
        const own = requests.filter(({ run }) => run === runs).length;
        assert.ok(own <= Math.ceil((passed - begun) / DAY), `${what}: more than one request in a day of the process`);
      }
      assert.ok(wakes <= 12 * 24 + 3 * (requests.length + jumps + runs) + 12, `${what}: ${wakes} wakes`);
      for (const [index, later] of requests.entries()) {
        for (const earlier of requests.slice(0, index)) {
          assert.ok(utcDay(earlier.clock) !== utcDay(later.clock) || later.passed - earlier.passed >= DAY, `${what}: two requests in one day of the clock`);
        }
      }
      if (steady) {
        // Whatever was stored, the reports begin within three days, and then no day is left out.
        assert.ok(requests[0]!.passed <= 3 * DAY, `${what}: waited for a moment that is still to come`);
        const days = requests.map(({ clock }) => utcDay(clock));
        assert.deepEqual(days, days.map((_, index) => days[0]! + index), what);
        assert.ok(days.length >= 9, what);
        for (const at of cursors.rows.values()) assert.ok(at.getTime() <= passed + offset, `${what}: a wrong moment is still stored`);
      }
    }
  });
}

/** The clock is set back over midnight while the report of the new day waits for its moment. */
async function clockSetBack() {
  const { startTelemetry } = await import("./send");
  const today = Date.parse("2026-12-24T00:00:00Z");
  let now = today + DAY - HOUR / 2, requests = 0;
  const timers: { at: number; run: () => Promise<void> }[] = [];
  await withoutNetwork(() => { requests++; }, async () => {
    await startTelemetry({ setting: { on: true }, environment: "prod", published: true, url: "http://telemetry.test/", facts: async () => facts, random: () => 0,
      cursors: storedCursors(new Date(today - 9 * DAY), new Date(today + HOUR)), now: () => now, uptime: () => 0, after: (delay, run) => { timers.push({ at: now + delay, run }); } });
    assert.equal(timers[0]!.at, today + DAY);
    now = today + DAY - HOUR;
    await timers.shift()!.run();
    assert.deepEqual([requests, timers.length], [0, 1], "that day has its report");
    now = timers[0]!.at;
    await timers.shift()!.run();
    assert.deepEqual([requests, now], [1, today + DAY]);
  });
}

/** With the timer of Node, which takes a wait of more than 24.8 days for none at all. */
async function realTimer() {
  const { startTelemetry } = await import("./send");
  const realSetTimeout = globalThis.setTimeout;
  const waits: number[] = [], timers: NodeJS.Timeout[] = [];
  let requests = 0;
  globalThis.setTimeout = ((run: () => void, delay: number) => {
    const timer = realSetTimeout(run, delay);
    waits.push(delay); timers.push(timer);
    return timer;
  }) as typeof setTimeout;
  const on = { setting: { on: true }, environment: "prod", published: true, url: "http://telemetry.test/", facts: async () => facts };
  try {
    await withoutNetwork(() => { requests++; }, async () => {
      const far = [30 * DAY, 400 * DAY, 36500 * DAY].map(ahead => new Date(Date.now() + ahead));
      const past = new Date(Date.now() - 10 * DAY);
      for (const moment of [...far, new Date(NaN)]) {
        for (const cursors of [storedCursors(moment), storedCursors(past, moment), storedCursors(moment, moment)]) await startTelemetry({ ...on, cursors });
      }
      const started = waits.length;
      assert.equal(started, 12);
      await new Promise(resolve => realSetTimeout(resolve, 1000));
      assert.deepEqual([requests, waits.length], [0, started], "nothing is sent and nothing wakes");
      assert.ok(waits.every(wait => wait <= HOUR));

      // A report that is due goes out through the same timer, once.
      const cursors = storedCursors(past, past);
      await startTelemetry({ ...on, cursors, random: () => 0 });
      await new Promise(resolve => realSetTimeout(resolve, 500));
      assert.deepEqual([requests, waits.length], [1, started + 2]);
      assert.ok(Math.abs(cursors.rows.get("telemetry-last-report")!.getTime() - Date.now()) < 60_000);
    });
  } finally {
    globalThis.setTimeout = realSetTimeout;
    timers.forEach(timer => clearTimeout(timer));
  }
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

/** Whoever follows the documented steps with the example file switches the report off. */
function documentedSwitch() {
  const example = read(".env.example"), line = "MUSUBI_TELEMETRY=off";
  assert.doesNotMatch(example, /^\s*(export\s+)?(MUSUBI_TELEMETRY|DO_NOT_TRACK)\s*=/m, "an active line would win over one added above it");
  for (const page of ["operations/telemetry.mdx", "guides/self-hosting.mdx"])
    assert.match(read(`packages/docs/src/content/docs/${page}`), /[Cc]hange or add this line once in `\.env`, then run\s`docker compose up -d`:\n\n```sh\nMUSUBI_TELEMETRY=off\n```/, page);
  const uncommented = example.replace(`\n#${line}\n`, `\n${line}\n`);
  assert.notEqual(uncommented, example, "the example holds the line to uncomment");
  const directory = mkdtempSync(join(tmpdir(), "musubi-compose-"));
  const { MUSUBI_TELEMETRY: _telemetry, DO_NOT_TRACK: _track, ...env } = process.env;
  /** What the API container gets from this .env. */
  const setting = (file: string, dotenv: string) => {
    writeFileSync(join(directory, ".env"), dotenv);
    const config = execFileSync("docker", ["compose", "--project-directory", directory, "-f", join(directory, file), "config", "--format", "json"],
      { env: { ...env, POSTGRES_PASSWORD: "made-up" }, encoding: "utf8" });
    return (JSON.parse(config) as { services: { api: { environment: Record<string, string> } } }).services.api.environment.MUSUBI_TELEMETRY;
  };
  try {
    for (const file of ["docker-compose.yml", "docker-compose.api.yml", "docker-compose.dokploy.yml"]) {
      copyFileSync(join(root, file), join(directory, file));
      assert.equal(setting(file, example), undefined, `${file}: the example leaves the default`);
      for (const [where, dotenv] of Object.entries({ uncommented, above: `${line}\n${example}`, below: `${example}\n${line}\n` }))
        assert.equal(setting(file, dotenv), "off", `${file}: ${where}`);
    }
    // An .env copied from an earlier example: the line in it has to be changed.
    const earlier = example.replace(`\n#${line}\n`, "\nMUSUBI_TELEMETRY=on\n");
    assert.equal(setting("docker-compose.yml", `${line}\n${earlier}`), "on", "the last line counts");
    assert.equal(setting("docker-compose.yml", earlier.replace("MUSUBI_TELEMETRY=on", line)), "off");
  } finally {
    rmSync(directory, { recursive: true });
  }
}

/** The timer of a report comes due while the server finishes what it has begun. */
async function stopping() {
  const { startTelemetry } = await import("./send");
  const today = Date.parse("2026-12-24T00:00:00Z"), last = new Date(today - HOUR);
  const cursors = storedCursors(new Date(today - 9 * DAY), last);
  const timers: (() => Promise<void>)[] = [];
  let requests = 0;
  await withoutNetwork(() => { requests++; }, async () => {
    await startTelemetry({ setting: { on: true }, environment: "prod", published: true, url: "http://telemetry.test/", facts: async () => facts, random: () => 0,
      cursors, now: () => today, uptime: () => 0, after: (_delay, run) => { timers.push(run); } });
    stopHere();
    await timers.shift()!();
  });
  assert.deepEqual([requests, cursors.rows.get("telemetry-last-report")], [0, last], "the report stays for the next server");
}

async function main() {
  closedForm();
  ranges();
  errorCodes();
  await dates();
  await anyClock();
  await clockSetBack();
  await realTimer();
  await marker();
  await off();
  await network();
  documentation();
  documentedSwitch();
  await stopping();
  console.log("telemetry report: PASS");
}

void main().catch((error) => { console.error(error); process.exitCode = 1; });
