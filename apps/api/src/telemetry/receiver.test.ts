// The receiver takes only the closed form, limits what one address can send,
// writes no address anywhere, and passes on totals, once, for finished days.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createReceiver, LIMITS } from "./receiver";
import type { TelemetryReport } from "./report";
import { dayTotals, MOST_VERSIONS, sendTotals, type Total } from "./totals";

const report = (change: Partial<TelemetryReport> = {}): TelemetryReport => ({ format: 1, id: randomBytes(16).toString("hex"), version: "0.2.26", arch: "x64",
  people: "0-9", calendars: "0-49", events: "0-999", providers: ["google"], features: ["tasks", "email"], errors: {}, ...change });

/** Serves a receiver on a directory of its own while `run` uses it. */
async function withReceiver(options: { now: () => number; forward: (dayStart: number, totals: Total[]) => Promise<void>; limits?: typeof LIMITS },
  run: (receiver: Awaited<ReturnType<typeof createReceiver>>, send: (body: TelemetryReport, ip?: string) => Promise<number>, directory: string, logged: string[]) => Promise<void>) {
  const directory = mkdtempSync(join(tmpdir(), "musubi-receiver-")), logged: string[] = [];
  const log = (message: string) => { logged.push(message); };
  const receiver = await createReceiver({ directory, logger: { info: log, warn: log, error: log }, ...options });
  const server = receiver.app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/report`;
  const send = async (body: TelemetryReport, ip = "203.0.113.1") => (await fetch(url, { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": ip }, body: JSON.stringify(body) })).status;
  try { await run(receiver, send, directory, logged); }
  finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    rmSync(directory, { recursive: true });
  }
}

const servers = (totals: Total[]) => totals.filter(({ name }) => name === "musubi_servers").reduce((sum, { value }) => sum + value, 0);

/** Every accepted report is in exactly one sample, and no day gets a second one. */
async function midnight() {
  const evening = Date.parse("2027-01-04T23:59:59.999Z"), DAY = 24 * 3600_000;
  let now = evening;
  const samples: [day: string, servers: number][] = [];
  const forward = async (dayStart: number, totals: Total[]) => { samples.push([new Date(dayStart).toISOString().slice(0, 10), servers(totals)]); };
  await withReceiver({ now: () => now, forward, limits: { ...LIMITS, perAddress: 10_000, storedPerAddress: 10_000 } }, async (receiver, send, directory) => {
    let accepted = 0;
    // One after the other, as receiver_main.ts calls it.
    let closing = Promise.resolve();
    const close = () => closing = closing.then(receiver.forwardFinishedDays);
    for (let round = 0; round < 25; round++) {
      now = evening + round * DAY;
      // The day ends while reports are being written.
      const sending = Array.from({ length: 12 }, async (_, index) => {
        if (index === 6) { now += 1; await close(); }
        assert.equal(await send(report()), 204);
        accepted++;
        if (index % 4 === 0) { now = Math.max(now, evening + round * DAY + 1); await close(); }
      });
      await Promise.all(sending);
    }
    now += DAY;
    await receiver.forwardFinishedDays();
    assert.equal(new Set(samples.map(([day]) => day)).size, samples.length, "no day has a second sample");
    assert.equal(samples.reduce((sum, [, count]) => sum + count, 0), accepted, "no report is lost or counted twice");

    // A clock that is set back over midnight does not open a finished day again,
    // and a day that is still open keeps its reports.
    const before = samples.length;
    const early = report();
    await send(early);
    now += DAY;
    await send(report());
    now -= DAY;
    assert.equal(await send(early), 204);
    const finished = new Date(now).toISOString().slice(0, 10);
    now = Date.parse(finished) + 2 * DAY;
    await receiver.forwardFinishedDays();
    now -= 1;
    const late = report();
    assert.equal(await send(late), 204);
    now += 1;
    assert.equal(await send(late), 204);
    assert.deepEqual(readdirSync(directory), [`${new Date(now).toISOString().slice(0, 10)}.jsonl`]);
    now += DAY;
    await receiver.forwardFinishedDays();
    assert.deepEqual(samples.slice(before).map(([, count]) => count), [1, 1, 1]);
  });
}

/** The day ends after a report was given to it and before the report is in its file. */
async function slowWrite() {
  let now = Date.parse("2027-01-04T23:59:59.999Z");
  const samples: number[] = [];
  const append = fsPromises.appendFile;
  try {
    await withReceiver({ now: () => now, forward: async (_dayStart, totals) => { samples.push(servers(totals)); } }, async (receiver, send) => {
      assert.equal(await send(report()), 204);
      let closing = Promise.resolve();
      fsPromises.appendFile = async (...args) => {
        now += 1;
        closing = receiver.forwardFinishedDays();
        // Closing the day has to wait for this write. Without that it is done long before the time is up.
        await Promise.race([closing, new Promise(resolve => setTimeout(resolve, 200))]);
        await append(...args);
      };
      syncBuiltinESMExports();
      assert.equal(await send(report()), 204);
      await closing;
      assert.deepEqual(samples, [2]);
      await receiver.forwardFinishedDays();
      assert.deepEqual(samples, [2], "no second sample for the day");
    });
  } finally {
    fsPromises.appendFile = append;
    syncBuiltinESMExports();
  }
}

/** A server that sends without a pause fills neither the disk nor the log, and does not keep others out. */
async function storm() {
  const now = Date.parse("2027-01-04T10:00:00Z");
  await withReceiver({ now: () => now, forward: async () => {} }, async (receiver, send, directory, logged) => {
    const count = () => readFileSync(join(directory, "2027-01-04.jsonl"), "utf8").split("\n").filter(Boolean).length;
    for (let hour = 1; hour <= 3; hour++) {
      for (let batch = 0; batch < 20; batch++) {
        const answers = await Promise.all(Array.from({ length: 50 }, () => send(report())));
        assert.equal(answers.filter(status => status === 204).length, batch === 0 ? LIMITS.storedPerAddress : 0);
        assert.ok(answers.every(status => status === 204 || status === 429));
      }
      assert.equal(await send(report(), "203.0.113.2"), 204, "another server still reports");
      assert.equal(count(), hour * (LIMITS.storedPerAddress + 1));
      receiver.forgetAddresses();
    }
    assert.deepEqual(logged, []);
  });
}

/** One address: 4 stored reports and 20 requests of any kind, both until the addresses are forgotten. */
async function addressLimits() {
  assert.deepEqual([LIMITS.storedPerAddress, LIMITS.perAddress], [4, 20]);
  const now = Date.parse("2027-01-04T10:00:00Z");
  await withReceiver({ now: () => now, forward: async () => {} }, async (receiver, send) => {
    const invalid = { ...report(), people: "7" } as unknown as TelemetryReport;
    for (let hour = 0; hour < 2; hour++) {
      const first = report();
      // Refused and repeated ones take nothing from the four.
      for (let i = 0; i < 5; i++) assert.equal(await send(invalid), 400);
      for (let i = 0; i < 5; i++) assert.equal(await send(first), 204);
      for (let i = 0; i < 3; i++) assert.equal(await send(report()), 204);
      assert.equal(await send(report()), 429, "the fifth report");
      assert.equal(await send(first), 204, "a repeated one is still recognised");
      // 15 requests so far. The rest of the 20 may be anything, and then nothing is read.
      for (let i = 0; i < 5; i++) assert.equal(await send(invalid), 400);
      assert.equal(await send(invalid), 429);
      assert.equal(await send(first), 429);
      assert.equal(await send(report(), "203.0.113.2"), 204, "another address has its own limits");
      receiver.forgetAddresses();
    }
  });
}

/** Reports the proxy refused are counted for their day, also after a restart and without any other report. */
async function refusedReports() {
  const DAY = 24 * 3600_000;
  let now = Date.parse("2027-01-04T10:00:00Z");
  const samples: (number | undefined)[][] = [];
  const forward = async (_dayStart: number, totals: Total[]) => { samples.push([servers(totals), totals.find(({ name }) => name === "musubi_refused_reports")?.value]); };
  await withReceiver({ now: () => now, forward, limits: { ...LIMITS, perDay: 5 } }, async (receiver, send, directory, logged) => {
    const refuse = async (from: typeof receiver, times: number) => {
      const server = from.app.listen(0, "127.0.0.1");
      await new Promise(resolve => server.once("listening", resolve));
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/refused`;
      const answers = await Promise.all(Array.from({ length: times }, async () => (await fetch(url)).status));
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      assert.deepEqual(answers, Array(times).fill(403));
    };
    await refuse(receiver, 2);
    assert.equal(await send(report()), 204);
    const quiet = { info() {}, warn() {}, error(message: string) { logged.push(message); } };
    const restarted = await createReceiver({ directory, logger: quiet, forward, now: () => now, limits: { ...LIMITS, perDay: 5 } });
    await refuse(restarted, 2);
    assert.deepEqual(readFileSync(join(directory, "2027-01-04.jsonl"), "utf8").split("\n").filter(line => line && !line.startsWith("{")), Array(4).fill("refused"));
    now += DAY;
    // A flood stops being written at the limit of a day.
    await refuse(restarted, 40);
    now += DAY;
    assert.equal(await send(report()), 204);
    now += DAY;
    await restarted.forwardFinishedDays();
    assert.deepEqual(samples, [[1, 4], [0, 5], [1, 0]], "a day with nothing refused says zero");
    assert.deepEqual(logged, []);
  });
}

async function main() {
  await addressLimits();
  await refusedReports();
  await midnight();
  await slowWrite();
  await storm();
  const directory = mkdtempSync(join(tmpdir(), "musubi-receiver-"));
  const logged: unknown[] = [];
  const log = (message: string, fields?: object) => { logged.push([message, fields]); };
  const forwarded: { dayStart: number; totals: Total[] }[] = [];
  let rustrakIsDown = false;
  let now = Date.parse("2027-01-04T10:00:00Z");
  const options = { directory, logger: { info: log, warn: log, error: log }, now: () => now, limits: { ...LIMITS, perAddress: 3, addresses: 4 },
    forward: async (dayStart: number, totals: Total[]) => { if (rustrakIsDown) throw new Error("down"); forwarded.push({ dayStart, totals }); } };
  let receiver = await createReceiver(options);
  let server = receiver.app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  const close = async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); };
  const post = async (body: unknown, ip: string) => (await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/report`, {
    method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": ip, "user-agent": "secret-agent" }, body: typeof body === "string" ? body : JSON.stringify(body) })).status;
  const stderr = process.stderr.write, errors: string[] = [];
  process.stderr.write = (chunk: string | Uint8Array) => { errors.push(String(chunk)); return true; };
  try {
    const first = report();
    assert.equal(await post(first, "203.0.113.1"), 204);
    assert.equal(await post(first, "203.0.113.1"), 204, "a report that arrives twice is taken and counted once");
    // Refused: anything outside the form, broken JSON and a large body. They count for the address too.
    assert.equal(await post({ ...report(), host: "secret-host" }, "203.0.113.2"), 400);
    assert.equal(await post("{secret-host", "203.0.113.2"), 400);
    assert.equal(await post({ ...report(), x: "secret-host".repeat(1000) }, "203.0.113.2"), 413);
    assert.equal(await post(report(), "203.0.113.2"), 429);
    // One IPv6 network is one address.
    for (const ip of ["2001:db8::1", "2001:db8::2", "2001:db8:0:0:9::1"]) assert.equal(await post(report({ version: "0.2.27" }), ip), 204);
    assert.equal(await post(report(), "2001:db8::4"), 429);
    // A flood from ever new addresses is refused, not remembered.
    assert.equal(await post(report({ people: "10-49", errors: { "sync.push.failed": "1-9" } }), "203.0.113.4"), 204);
    assert.equal(await post(report(), "203.0.113.5"), 429);
    receiver.forgetAddresses();
    assert.equal(await post({ ...report(), format: 2 }, "203.0.113.2"), 400, "forgotten after the hour");

    // A restart on the same day keeps the reports and still knows the report that arrives twice.
    await close();
    writeFileSync(join(directory, "2027-01-04.jsonl"), `${readFileSync(join(directory, "2027-01-04.jsonl"), "utf8")}{"format":1,"id"`);
    receiver = await createReceiver(options);
    server = receiver.app.listen(0, "127.0.0.1");
    await new Promise(resolve => server.once("listening", resolve));
    assert.equal(await post(first, "203.0.113.1"), 204);
    assert.equal(await post(report({ version: "0.2.27" }), "203.0.113.1"), 204);

    // Nothing that was written or logged holds an address, a user agent or a refused body.
    const written = readdirSync(directory).map(name => readFileSync(join(directory, name), "utf8")).join() + JSON.stringify(logged) + errors.join();
    assert.doesNotMatch(written, /203\.0\.113|2001:|:db8|32\.1\.13\.184|secret|127\.0\.0\.1/);
    assert.ok(logged.some(entry => JSON.stringify(entry).includes("unreadable_reports")), "a damaged line is reported");

    // The running day stays here. A finished one goes out once, and not before Rustrak takes it.
    await receiver.forwardFinishedDays();
    assert.equal(forwarded.length, 0);
    now += 24 * 3600_000;
    rustrakIsDown = true;
    await assert.rejects(receiver.forwardFinishedDays());
    assert.deepEqual(readdirSync(directory), ["2027-01-04.jsonl"]);
    rustrakIsDown = false;
    await receiver.forwardFinishedDays();
    await receiver.forwardFinishedDays();
    assert.deepEqual(readdirSync(directory), []);
    assert.equal(forwarded.length, 1);
    assert.equal(forwarded[0]!.dayStart, Date.parse("2027-01-04T00:00:00Z"));
    const value = (name: string, ...labels: string[]) => forwarded[0]!.totals.find(total => total.name === name && Object.values(total.attributes).join() === labels.join())?.value;
    assert.equal(value("musubi_servers", "0.2.26"), 2);
    assert.equal(value("musubi_servers", "0.2.27"), 4);
    assert.equal(value("musubi_servers_by_people", "0-9"), 5);
    assert.equal(value("musubi_servers_by_people", "10-49"), 1);
    assert.equal(value("musubi_servers_by_feature", "email"), 6);
    assert.equal(value("musubi_servers_by_error", "sync.push.failed", "1-9", "0.2.26"), 1);
    assert.ok(!JSON.stringify(forwarded).includes(first.id), "no id is passed on");
  } finally {
    process.stderr.write = stderr;
    await close();
    rmSync(directory, { recursive: true });
  }

  // Made-up versions do not become endless series.
  const invented = Array.from({ length: 300 }, (_, index) => report({ version: `9.9.${index}` }));
  const versions = dayTotals([...invented, report(), report()]).filter(({ name }) => name === "musubi_servers");
  assert.equal(versions.length, MOST_VERSIONS + 1);
  assert.equal(versions.find(({ attributes }) => attributes.version === "0.2.26")!.value, 2);
  assert.equal(versions.reduce((sum, total) => sum + total.value, 0), 302);

  // The envelope holds the totals and nothing about the machine that sends it.
  let status = 200;
  const received: { url: string; headers: Record<string, unknown>; body: string }[] = [];
  const rustrak = createServer((request, response) => {
    let body = "";
    request.on("data", chunk => { body += chunk; });
    request.on("end", () => { received.push({ url: request.url!, headers: request.headers, body }); response.writeHead(status).end("{}"); });
  });
  await new Promise<void>(resolve => rustrak.listen(0, "127.0.0.1", resolve));
  try {
    const dsn = `http://publickey@127.0.0.1:${(rustrak.address() as AddressInfo).port}/7`;
    const day = Date.parse("2027-01-04T00:00:00Z");
    await sendTotals(dsn, day, dayTotals([report({ providers: [], features: [] })]));
    assert.equal(received[0]!.url, "/api/7/envelope/", "the key is not in the address, which servers log");
    const [envelope, header, payload] = received[0]!.body.split("\n").map(line => JSON.parse(line));
    assert.deepEqual(envelope, {});
    assert.equal(header.item_count, payload.items.length);
    const { trace_id: _trace, ...item } = payload.items[0];
    assert.deepEqual(item, { timestamp: day / 1000 + 12 * 3600, name: "musubi_servers", type: "gauge", value: 1, attributes: { version: { type: "string", value: "0.2.26" } } });
    await sendTotals(dsn, day, dayTotals([report({ providers: [], features: [] })]));
    assert.equal(received[1]!.body, received[0]!.body, "a day sent again is the same envelope, which Rustrak stores once");
    await sendTotals(dsn, day, []);
    assert.equal(received.length, 2, "a day without reports needs no request");
    status = 429;
    await assert.rejects(sendTotals(dsn, day, dayTotals([report()])), /429/);
  } finally {
    rustrak.closeAllConnections();
    await new Promise(resolve => rustrak.close(resolve));
  }
  console.log("telemetry receiver: PASS");
}

void main().catch((error) => { console.error(error); process.exitCode = 1; });
