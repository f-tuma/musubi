// Counts the API's own error records by their code. Nothing else of a record is
// read, except the closed reason of failed sync work.
import type { StructuredLogger } from "@musubi/config/logger";
import { ERROR_CODES, ERROR_RANGES, rangeOf, type ErrorCode, type TelemetryReport } from "./report";

const codes = new Set<string>(ERROR_CODES);
const known = (code: string): code is ErrorCode => codes.has(code);

function errorCode(message: string, reason: unknown): ErrorCode {
  const code = message === "sync.work.failed" && typeof reason === "string" ? `${message}/${reason}` : message;
  return known(code) ? code : "other";
}

/** Starts counting. Each call of the result gives the counts since the call before. */
export function countErrors(logger: StructuredLogger): () => TelemetryReport["errors"] {
  let counts = new Map<ErrorCode, number>();
  const next = logger.sink;
  logger.sink = (level, message, fields) => {
    // The access log repeats every failed request that `http.request.failed` reports.
    if (level === "error" && message !== "http.request.completed") {
      const code = errorCode(message, fields.reason);
      counts.set(code, (counts.get(code) ?? 0) + 1);
    }
    next?.(level, message, fields);
  };
  return () => {
    const taken = counts;
    counts = new Map();
    return Object.fromEntries([...taken].map(([code, count]) => [code, rangeOf(ERROR_RANGES, count)]));
  };
}
