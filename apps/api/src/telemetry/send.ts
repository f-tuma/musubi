// Sends one small anonymous report a day from a published image to the Musubi
// project, unless the operator switched it off. What it holds is in report.ts.
// This is separate from SENTRY_DSN, which reports to the operator only.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { config, logger, type TelemetrySetting } from "@musubi/config";
import { getDispatchCursor, setDispatchCursor } from "@musubi/db";
import { PRODUCT_VERSION } from "@musubi/types";
import { unlessStopping } from "../scheduling";
import { countErrors } from "./errors";
import { readFacts } from "./facts";
import { ARCHITECTURES, parseReport, type TelemetryReport } from "./report";

export const TELEMETRY_URL = "https://telemetry.musubi.pro/v1/report";
export const FIELD_LIST_URL = "https://musubi.pro/docs/operations/telemetry/";
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const SEND_LIMIT_MS = 10_000;
/** When telemetry first ran on this database, and when the last report was sent. */
const FIRST_START = "telemetry-first-start", LAST_REPORT = "telemetry-last-report";

/** Written by apps/api/Dockerfile only for the build argument of the publishing workflow. */
const PUBLISHED_IMAGE_FILE = new URL("../../PUBLISHED_IMAGE", import.meta.url);

export function isPublishedImage(file: URL = PUBLISHED_IMAGE_FILE): boolean {
  try { return readFileSync(file, "utf8").trim() === "frgtndev/musubi"; }
  catch { return false; }
}

const nextUtcDay = (moment: number) => (Math.floor(moment / DAY_MS) + 1) * DAY_MS;

/** The first allowed moment: 24 hours after the first start, in a UTC day that has no report yet. */
export function allowedFrom(now: number, firstStart: number, lastReport: number | null): number {
  return Math.max(now, firstStart + DAY_MS, lastReport === null ? 0 : nextUtcDay(lastReport));
}

/** Puts together the day's report and refuses it when a part is not on the list. */
export async function buildReport(errors: TelemetryReport["errors"], facts = readFacts): Promise<TelemetryReport> {
  const arch = ARCHITECTURES.find(name => name === process.arch) ?? "other";
  const report = parseReport({ format: 1, id: randomBytes(16).toString("hex"), version: PRODUCT_VERSION, arch, ...await facts(), errors });
  if (!report) throw new Error("The telemetry report does not match its form");
  return report;
}

/** One request with a short time limit. It is never repeated: a day whose report fails is left out. */
export async function postReport(url: string, report: TelemetryReport): Promise<"accepted" | "refused" | "failed"> {
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": "musubi-telemetry" },
      body: JSON.stringify(report),
      redirect: "error",
      signal: AbortSignal.timeout(SEND_LIMIT_MS),
    });
    await response.body?.cancel();
    if (response.ok) return "accepted";
    return response.status === 429 || response.status >= 500 ? "failed" : "refused";
  } catch {
    // No internet access, a firewall or a receiver that is down: all normal here.
    return "failed";
  }
}

type Options = {
  setting?: TelemetrySetting; environment?: string; published?: boolean;
  url?: string; now?: () => number; random?: () => number; facts?: typeof readFacts;
  /** Milliseconds that really passed, whatever happens to the clock. */
  uptime?: () => number;
  cursors?: { read: typeof getDispatchCursor; write: typeof setDispatchCursor };
  after?: (delayMs: number, run: () => Promise<void>) => void;
};

/**
 * Starts the daily report and says so in the log. Does nothing in development,
 * in tests, in an image that was not published by the project, and when it is
 * switched off: no request, no timer and nothing stored. Never throws, and no
 * failure in here reaches the rest of the server.
 *
 * At most one request a day, whatever is stored and wherever the clock goes:
 * one in each UTC day of the clock, and one in each 24 hours that this process
 * runs. A stored moment that is still to come was written by a wrong clock and
 * counts as now. It is replaced in the database only together with the next
 * report, because the wrong clock may just as well be the present one.
 */
export async function startTelemetry({
  setting = config.telemetry, environment = config.api.environment, published = isPublishedImage(),
  url = TELEMETRY_URL, now = Date.now, random = Math.random, facts = readFacts,
  uptime = () => performance.now(), cursors = { read: getDispatchCursor, write: setDispatchCursor },
  after = (delayMs, run) => { setTimeout(() => void run(), delayMs); },
}: Options = {}): Promise<void> {
  if (setting.invalid) {
    logger.warn("telemetry.invalid_setting", { variable: setting.invalid, result: "Anonymous telemetry is off",
      expected: setting.invalid === "MUSUBI_TELEMETRY" ? "on or off" : "0 or 1" });
  }
  if (!setting.on || environment !== "prod" || !published) return;

  const takeErrors = countErrors(logger);
  const quietly = async (run: () => Promise<void>) => {
    try { await run(); }
    catch (error) { logger.info("telemetry.skipped", { error }); }
  };

  await quietly(async () => {
    const begun = uptime();
    /** How long this process has to run before it may send. */
    let heldUntil = 0;
    const holdUntil = (runtime: number) => { heldUntil = Math.max(heldUntil, runtime); };

    const [storedStart, storedReport] = [await cursors.read(FIRST_START), await cursors.read(LAST_REPORT)];
    let firstStart = storedStart?.getTime() ?? now();
    let lastReport = storedReport?.getTime() ?? null;
    if (!storedStart) {
      await cursors.write(FIRST_START, new Date(firstStart));
      holdUntil(DAY_MS);
    }

    /** Written so that a date that is no date counts as wrong too. */
    const correctFuture = () => {
      const moment = now();
      if (firstStart <= moment && (lastReport === null || lastReport <= moment)) return;
      if (!(firstStart <= moment)) firstStart = moment;
      if (lastReport !== null && !(lastReport <= moment)) lastReport = moment;
      // The wrong moment may hide a report that has just been sent.
      holdUntil(uptime() - begun + DAY_MS);
    };
    const report = async () => {
      // Stored before it is sent: a restart leaves a gap, never a second report.
      await cursors.write(LAST_REPORT, new Date(lastReport!));
      if (firstStart !== storedStart?.getTime()) await cursors.write(FIRST_START, new Date(firstStart));
      const content = await buildReport(takeErrors(), facts);
      const result = await postReport(url, content);
      if (result === "accepted") logger.info("telemetry.sent", { report: content });
      else logger.info("telemetry.not_sent", { result });
    };
    /** Wakes at least every hour and looks at the clock again, so no wait depends on a moment far away. */
    const plan = () => {
      correctFuture();
      const moment = now();
      const from = Math.max(allowedFrom(moment, firstStart, lastReport), moment + Math.ceil(heldUntil - (uptime() - begun)));
      const wait = from - moment + Math.floor(random() * (nextUtcDay(from) - from));
      after(Math.min(wait, HOUR_MS), async () => {
        correctFuture();
        const woken = now();
        const allowed = allowedFrom(woken, firstStart, lastReport) === woken && uptime() - begun >= heldUntil;
        if (wait > HOUR_MS || !allowed) return plan();
        lastReport = woken;
        holdUntil((Math.floor((uptime() - begun) / DAY_MS) + 1) * DAY_MS);
        plan();
        await unlessStopping(() => quietly(report));
      });
    };
    plan();
    logger.info("telemetry.enabled", {
      purpose: "One small anonymous report a day tells the Musubi project how many servers run which version, how large they roughly are, what they use and which errors they meet.",
      switchOff: "Change or add the line MUSUBI_TELEMETRY=off once in .env, then run docker compose up -d.",
      fields: FIELD_LIST_URL,
      firstReportNotBefore: new Date(firstStart + DAY_MS).toISOString(),
    });
  });
}
