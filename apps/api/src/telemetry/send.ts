// Sends one small anonymous report a day from a published image to the Musubi
// project, unless the operator switched it off. What it holds is in report.ts.
// This is separate from SENTRY_DSN, which reports to the operator only.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { config, logger, type TelemetrySetting } from "@musubi/config";
import { getDispatchCursor, setDispatchCursor } from "@musubi/db";
import { PRODUCT_VERSION } from "@musubi/types";
import { countErrors } from "./errors";
import { readFacts } from "./facts";
import { ARCHITECTURES, parseReport, type TelemetryReport } from "./report";

export const TELEMETRY_URL = "https://telemetry.musubi.pro/v1/report";
export const FIELD_LIST_URL = "https://musubi.pro/docs/operations/telemetry/";
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const SEND_LIMIT_MS = 10_000;
/** When telemetry first ran on this database, and when the last report was due. */
const FIRST_START = "telemetry-first-start", LAST_REPORT = "telemetry-last-report";

/** Written by apps/api/Dockerfile only for the build argument of the publishing workflow. */
const PUBLISHED_IMAGE_FILE = new URL("../../PUBLISHED_IMAGE", import.meta.url);

export function isPublishedImage(file: URL = PUBLISHED_IMAGE_FILE): boolean {
  try { return readFileSync(file, "utf8").trim() === "frgtndev/musubi"; }
  catch { return false; }
}

/** Random moment of the first UTC day that has no report yet and starts to be allowed 24 hours after the first start. */
export function nextReportAt(now: number, firstStart: number, lastReport: number | null, random: () => number = Math.random): number {
  const nextDay = lastReport === null ? 0 : (Math.floor(lastReport / DAY_MS) + 1) * DAY_MS;
  const from = Math.max(now, firstStart + DAY_MS, nextDay);
  const dayEnd = (Math.floor(from / DAY_MS) + 1) * DAY_MS;
  return from + Math.floor(random() * (dayEnd - from));
}

/** Puts together the day's report and refuses it when a part is not on the list. */
export async function buildReport(errors: TelemetryReport["errors"], facts = readFacts): Promise<TelemetryReport> {
  const arch = ARCHITECTURES.find(name => name === process.arch) ?? "other";
  const report = parseReport({ format: 1, id: randomBytes(16).toString("hex"), version: PRODUCT_VERSION, arch, ...await facts(), errors });
  if (!report) throw new Error("The telemetry report does not match its form");
  return report;
}

/** One request with a short time limit. A refusal is final; a failure may be tried again. */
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
  after?: (delayMs: number, run: () => Promise<void>) => void;
};

/**
 * Starts the daily report and says so in the log. Does nothing in development,
 * in tests, in an image that was not published by the project, and when it is
 * switched off: no request, no timer and nothing stored. Never throws, and no
 * failure in here reaches the rest of the server.
 */
export async function startTelemetry({
  setting = config.telemetry, environment = config.api.environment, published = isPublishedImage(),
  url = TELEMETRY_URL, now = Date.now, random = Math.random, facts = readFacts,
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
  const send = async (report: TelemetryReport, secondTry: boolean) => {
    const result = await postReport(url, report);
    if (result === "accepted") return void logger.info("telemetry.sent", { report });
    logger.info("telemetry.not_sent", { result });
    // At most one more try, and only while it still counts for the same day.
    const again = now() + HOUR_MS;
    if (result === "failed" && !secondTry && Math.floor(again / DAY_MS) === Math.floor(now() / DAY_MS)) {
      after(HOUR_MS, () => quietly(() => send(report, true)));
    }
  };

  await quietly(async () => {
    let firstStart = (await getDispatchCursor(FIRST_START))?.getTime();
    if (firstStart === undefined) await setDispatchCursor(FIRST_START, new Date(firstStart = now()));
    let lastReport = (await getDispatchCursor(LAST_REPORT))?.getTime() ?? null;

    const schedule = () => {
      const due = nextReportAt(now(), firstStart, lastReport, random);
      after(due - now(), async () => {
        lastReport = due;
        schedule();
        await quietly(async () => {
          // Stored before it is sent: a restart leaves a gap, never a second report.
          await setDispatchCursor(LAST_REPORT, new Date(due));
          await send(await buildReport(takeErrors(), facts), false);
        });
      });
    };
    schedule();
    logger.info("telemetry.enabled", {
      purpose: "One small anonymous report a day tells the Musubi project how many servers run which version, how large they roughly are, what they use and which errors they meet.",
      switchOff: "Set MUSUBI_TELEMETRY=off and recreate the API container.",
      fields: FIELD_LIST_URL,
      firstReportNotBefore: new Date(firstStart + DAY_MS).toISOString(),
    });
  });
}
