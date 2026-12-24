// Runs the telemetry receiver as a process of its own. It needs no database and
// none of the API's configuration. docs/telemetry-receiver.md says how.
import { StructuredLogger } from "@musubi/config/logger";
import { nonOverlapping } from "../scheduling";
import { createReceiver } from "./receiver";
import { sendTotals } from "./totals";

const HOUR_MS = 60 * 60 * 1000;
const logger = new StructuredLogger("info");

async function main() {
  const { TELEMETRY_RECEIVER_DSN: dsn = "", TELEMETRY_RECEIVER_DIR: directory = "", TELEMETRY_RECEIVER_PORT: port = "7540" } = process.env;
  if (!/^https?:\/\/[^/@:]+@[^/@]+(\/.*)?\/\d+$/.test(dsn)) throw new Error("TELEMETRY_RECEIVER_DSN must be the DSN of a Rustrak project");
  if (!directory) throw new Error("TELEMETRY_RECEIVER_DIR must name the directory for the reports of the running day");

  const receiver = await createReceiver({ directory, logger, forward: (dayStart, totals) => sendTotals(dsn, dayStart, totals) });
  const forward = nonOverlapping(async () => {
    // The day's file stays until it is sent, so the next hour tries again.
    await receiver.forwardFinishedDays().catch((error: unknown) => logger.error("telemetry.receiver.forward_failed", { error }));
  }, () => logger.warn("telemetry.receiver.forward_skipped"));
  void forward();
  setInterval(() => void forward(), HOUR_MS);
  setInterval(receiver.forgetAddresses, HOUR_MS);
  const server = receiver.app.listen(Number(port), "0.0.0.0", (error) => {
    if (error) throw error;
    logger.info("telemetry.receiver.started", { port: Number(port) });
  });
  process.once("SIGTERM", () => server.close(() => process.exit(0)));
}

void main().catch((error: unknown) => {
  logger.error("telemetry.receiver.start_failed", { error });
  process.exitCode = 1;
});
