import { diagnosticFetchFor } from "@/lib/serverDiagnostics";

type ErrorLike = {
  message?: string;
  status?: number | string;
  statusCode?: number | string;
};

const messageOf = (error: unknown) => {
  if (typeof error === "string") return error;
  if (error && typeof error === "object" && "message" in error) {
    return String((error as ErrorLike).message ?? "");
  }
  return "";
};

/** The HTTP status of a failure; some errors carry it only in "503: …". */
export function statusOf(error: unknown) {
  const { status, statusCode } = (error && typeof error === "object" ? error : {}) as ErrorLike;
  const parsed = Number(status ?? statusCode ?? NaN);
  if (Number.isFinite(parsed)) return parsed;
  const [prefix] = messageOf(error).match(/^\d+/) ?? [];
  return prefix === undefined ? undefined : Number(prefix);
}

/** `Retry-After` is a number of seconds or an HTTP date; the result is in epoch milliseconds. */
export function readRetryAfter(headers: Headers) {
  const header = headers.get("retry-after")?.trim();
  if (!header) return undefined;
  const at = /^\d+$/.test(header) ? Date.now() + Number(header) * 1000 : Date.parse(header);
  return Number.isSafeInteger(at) ? at : undefined;
}

/** When the server takes requests again (`Retry-After`), and its clock when it answered (`Date`). */
export function answerTimes(headers: Headers) {
  const date = Date.parse(headers.get("date") ?? "");
  return { answeredAt: Number.isSafeInteger(date) ? date : undefined, comeBackAt: readRetryAfter(headers) };
}

/** When the server asked to be tried again, if it did. */
export function retryAtOf(error: unknown) {
  const { retryAt } = (error ?? {}) as { retryAt?: unknown };
  return typeof retryAt === "number" ? retryAt : undefined;
}

export function isAuthorizationError(error: unknown) {
  const status = statusOf(error);
  return status === 401 || status === 403;
}

export function isNetworkError(error: unknown) {
  const message = messageOf(error).toLowerCase();
  const status = statusOf(error) ?? NaN;
  if (status >= 400 && status <= 599) return false;
  return status === 0
    || message.includes("network request failed")
    || message.includes("failed to fetch")
    || message.includes("fetch failed")
    || message.includes("network error")
    || message.includes("internet connection")
    || message.includes("offline")
    || message.includes("unknownhostexception")
    || message.includes("unable to resolve host")
    || message.includes("could not resolve host")
    || message.includes("no address associated with hostname")
    || message.includes("socket hang up")
    || message.includes("connection refused");
}

const NOT_DECIDED = [401, 408, 425, 429];

/** Nothing is known about what became of the request: it may have been done. */
export function isUnanswered(error: unknown) {
  const status = statusOf(error);
  if (status) return status >= 500 || NOT_DECIDED.includes(status);
  const { name } = (error ?? {}) as { name?: string };
  return isNetworkError(error) || name === "AbortError" || name === "UnconfirmedError"
    // `fetch` fails with a TypeError, in other words on every platform.
    || name === "TypeError" || /abort|timed? ?out|connection/i.test(messageOf(error));
}

/** Fetch with a finite wait so weak connections end in actionable UI. */
export async function fetchWithTimeout(input: RequestInfo | URL, init?: RequestInit, timeoutMs = 18_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let rawUrl: string;
    if (typeof input === "string") rawUrl = input;
    else if (input instanceof URL) rawUrl = input.href;
    else rawUrl = input.url;
    const url = new URL(rawUrl);
    return await diagnosticFetchFor(url.origin)(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/** Friendly copy for user-triggered requests; preserves useful server errors. */
export function userFacingError(error: unknown, fallback = "Something went wrong. Please try again.") {
  const message = messageOf(error).replace(/^\d+:\s*/, "").trim();
  const lower = message.toLowerCase();
  const status = statusOf(error) ?? NaN;

  if (isNetworkError(error)) return "No internet connection. Check your connection and try again.";
  if (status === 408 || lower.includes("timeout") || lower.includes("timed out") || lower.includes("abort")) {
    return "The request took too long. Please try again.";
  }
  if ([502, 503, 504].includes(status)) {
    return "Musubi could not reach the server. Try again in a moment.";
  }
  return message || fallback;
}
