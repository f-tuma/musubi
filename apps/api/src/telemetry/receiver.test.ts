// The receiver takes only the closed form, limits what one address can send,
// writes no address anywhere, and passes on totals, once, for finished days.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createReceiver, LIMITS } from "./receiver";
import type { TelemetryReport } from "./report";
import { dayTotals, MOST_VERSIONS, sendTotals, type Total } from "./totals";

const report = (change: Partial<TelemetryReport> = {}): TelemetryReport => ({ format: 1, id: randomBytes(16).toString("hex"), version: "0.2.26", arch: "x64",
  people: "0-9", calendars: "0-49", events: "0-999", providers: ["google"], features: ["tasks", "email"], errors: {}, ...change });

async function main() {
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
    assert.equal(await post(first, "203.0.113.1"), 204, "a second try is taken and not counted");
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

    // A restart on the same day keeps the reports and still knows the second try.
    await close();
    writeFileSync(join(directory, "2027-01-04.jsonl"), `${readFileSync(join(directory, "2027-01-04.jsonl"), "utf8")}{"format":1,"id"`);
    receiver = await createReceiver(options);
    server = receiver.app.listen(0, "127.0.0.1");
    await new Promise(resolve => server.once("listening", resolve));
    assert.equal(await post(first, "203.0.113.1"), 204);
    assert.equal(await post(report({ version: "0.2.27" }), "203.0.113.1"), 204);

    // Nothing that was written or logged holds an address, a user agent or a refused body.
    const written = readdirSync(directory).map(name => readFileSync(join(directory, name), "utf8")).join() + JSON.stringify(logged) + errors.join();
    assert.doesNotMatch(written, /203\.0\.113|2001:|db8|secret|127\.0\.0\.1/);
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
