// The project's own small receiver of the anonymous daily reports. It takes
// only the closed form, stores no address and logs none, and passes on totals.
// It also counts the reports that the proxy in front of it refused.
import { appendFile, mkdir, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import express, { type ErrorRequestHandler } from "express";
import ipaddr from "ipaddr.js";
import type { StructuredLogger } from "@musubi/config/logger";
import { trustPrivateProxies } from "../middleware/proxy";
import { parseReport, type TelemetryReport } from "./report";
import { dayTotals, type Total } from "./totals";

const DAY_MS = 24 * 60 * 60 * 1000;

export const LIMITS = {
  /** Requests from one address between two calls of `forgetAddresses`. */
  perAddress: 20,
  /** Reports stored for one address in the same time. Refused and repeated ones do not count. */
  storedPerAddress: 4,
  /** Addresses remembered at once. A flood from more of them is refused. */
  addresses: 50_000,
  /** Reports kept for one day, and refused ones counted for it. */
  perDay: 50_000,
};

/** The line in a day's file for one report that the proxy refused. */
const REFUSED = "refused";

/** What is remembered for an address until `forgetAddresses`. */
type Sender = { requests: number; stored: number };

type Options = {
  directory: string;
  logger: Pick<StructuredLogger, "info" | "warn" | "error">;
  forward: (dayStart: number, totals: Total[]) => Promise<void>;
  now?: () => number;
  limits?: typeof LIMITS;
};

/** An IPv6 network counts as one address, because one machine can use all of it. */
function addressKey(ip: string | undefined): string {
  if (!ip || !ipaddr.isValid(ip)) return "unknown";
  const address = ipaddr.process(ip);
  return address.kind() === "ipv6" ? address.toByteArray().slice(0, 8).join(".") : address.toString();
}

export async function createReceiver({ directory, logger, forward, now = Date.now, limits = LIMITS }: Options) {
  await mkdir(directory, { recursive: true });
  const dayName = (moment: number) => new Date(moment).toISOString().slice(0, 10);
  const fileOf = (day: string) => join(directory, `${day}.jsonl`);

  /** A line that cannot be read was cut by a crash or changed from outside: it is reported and not counted. */
  async function readDay(day: string): Promise<{ reports: TelemetryReport[]; refused: number }> {
    const text = await readFile(fileOf(day), "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return "";
      throw error;
    });
    const all = text.split("\n").filter(Boolean), lines = all.filter(line => line !== REFUSED);
    const reports = lines.flatMap((line) => {
      try { return parseReport(JSON.parse(line)) ?? []; } catch { return []; }
    });
    if (reports.length < lines.length) logger.error("telemetry.receiver.unreadable_reports", { day, count: lines.length - reports.length });
    return { reports, refused: all.length - lines.length };
  }

  const openDay = async (day: string) => {
    const { reports, refused } = await readDay(day);
    return { day, seen: new Set(reports.map(({ id }) => id)), refused };
  };
  let today = await openDay(dayName(now()));
  /** The last day that was added up. No report is written into it or an earlier one. */
  let closed = "";
  /** One at a time: no report is still on its way into a day that is being closed. */
  let turn: Promise<unknown> = Promise.resolve();
  function inTurn<Result>(run: () => Promise<Result>): Promise<Result> {
    const result = turn.then(run);
    turn = result.catch(() => {});
    return result;
  }
  /** The day that runs at the moment of writing. */
  async function runningDay() {
    const running = dayName(now());
    // Only a clock that was set back still shows a closed day.
    const day = running > closed ? running : dayName(Date.parse(closed) + DAY_MS);
    if (day !== today.day) today = await openDay(day);
    return today;
  }
  /** The first line break ends a line that a crash cut off. */
  const write = (day: string, line: string) => appendFile(fileOf(day), `\n${line}\n`);
  /** Writes the report into the running day and returns the answer. */
  async function store(report: TelemetryReport, sender: Sender): Promise<204 | 429> {
    const { day, seen } = await runningDay();
    // The same report arrived before.
    if (seen.has(report.id)) return 204;
    if (sender.stored >= limits.storedPerAddress || seen.size >= limits.perDay) return 429;
    await write(day, JSON.stringify(report));
    seen.add(report.id);
    sender.stored++;
    return 204;
  }
  /** Nothing about the request is known here, only that there was one. */
  async function countRefused() {
    const running = await runningDay();
    if (running.refused >= limits.perDay) return;
    await write(running.day, REFUSED);
    running.refused++;
  }
  const senders = new Map<string, Sender>();

  const app = express();
  app.disable("x-powered-by");
  trustPrivateProxies(app);
  app.get("/ok", (_request, response) => { response.json({ ok: true }); });
  app.post("/v1/report", (request, response, next) => {
    const address = addressKey(request.ip);
    const sender = senders.get(address) ?? { requests: 0, stored: 0 };
    if (sender.requests >= limits.perAddress || (sender.requests === 0 && senders.size >= limits.addresses)) return void response.sendStatus(429);
    sender.requests++;
    senders.set(address, sender);
    response.locals.sender = sender;
    next();
  }, express.json({ limit: "4kb" }), async (request, response) => {
    const report = parseReport(request.body);
    if (!report) return void response.sendStatus(400);
    response.sendStatus(await inTurn(() => store(report, response.locals.sender as Sender)));
  });
  // Only the proxy calls this, for a report that did not come through Cloudflare.
  app.get("/refused", async (_request, response) => {
    await inTurn(countRefused);
    response.sendStatus(403);
  });
  app.use((_request, response) => { response.sendStatus(404); });
  // The answer and the log say nothing about the request: its body, address and headers may hold anything.
  const answerError: ErrorRequestHandler = (error: { status?: unknown; code?: unknown }, _request, response, _next) => {
    if (typeof error.status === "number" && error.status >= 400 && error.status < 500) return void response.sendStatus(error.status);
    logger.error("telemetry.receiver.store_failed", { code: typeof error.code === "string" ? error.code : "unknown" });
    response.sendStatus(503);
  };
  app.use(answerError);

  return {
    app,
    /** Called every hour. No address is remembered for longer than that. */
    forgetAddresses: () => senders.clear(),
    /** Sends the totals of every finished day, oldest first, and deletes its reports once Rustrak has them. */
    async forwardFinishedDays(): Promise<void> {
      const days = await inTurn(async () => {
        const finished = (await readdir(directory)).flatMap(name => /^(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(name)?.[1] ?? []).filter(day => day < dayName(now())).sort();
        closed = [closed, ...finished].sort().pop()!;
        return finished;
      });
      for (const day of days) {
        const { reports, refused } = await readDay(day);
        await forward(Date.parse(day), [...dayTotals(reports), { name: "musubi_refused_reports", value: refused, attributes: {} }]);
        await rm(fileOf(day));
        logger.info("telemetry.receiver.day_forwarded", { day, servers: reports.length, refused });
      }
    },
  };
}
