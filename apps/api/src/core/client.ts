import { config } from "@musubi/config";
import { createMusubi, retryAfter, StreamError, type MusubiClient } from "@musubi/syncd-client";

/** How long one request to the core may take, its answer included. */
const CALL_LIMIT_MS = 10_000;

/**
 * Why the core did not do what it was asked. `code` is the core's own error
 * code, or one of ours: `not_configured`, `unreachable`, `timeout`,
 * `bad_answer`, `no_account`, and `http_<status>` for an answer that is not the
 * core's. The core may add codes, so an unknown one is judged by `status`.
 * Neither the message nor the cause holds a credential.
 */
export class CoreError extends Error {
  readonly status?: number;
  /** Seconds the core asks to wait before the request is repeated. */
  readonly retryAfterSeconds?: number;
  readonly cause?: unknown;
  constructor(readonly code: string, detail?: string, options: { status?: number; retryAfterSeconds?: number; cause?: unknown } = {}) {
    super(`musubi-syncd: ${code}${detail ? `: ${detail}` : ""}`);
    this.name = "CoreError";
    this.cause = options.cause;
    this.status = options.status;
    this.retryAfterSeconds = options.retryAfterSeconds;
  }
}

/** A stream is limited until its answer begins, everything else until it ends. */
function limitedFetch(limitMs: number) {
  return async (request: Request): Promise<Response> => {
    if (!new URL(request.url).pathname.endsWith("/v1/stream")) {
      return fetch(request, { signal: AbortSignal.any([request.signal, AbortSignal.timeout(limitMs)]) });
    }
    const limit = new AbortController();
    const timer = setTimeout(() => limit.abort(new DOMException("No answer in time", "TimeoutError")), limitMs);
    try {
      return await fetch(request, { signal: AbortSignal.any([request.signal, limit.signal]) });
    } finally {
      clearTimeout(timer);
    }
  };
}

function connect(credential: string, limitMs: number): MusubiClient {
  if (!config.core) throw new CoreError("not_configured");
  return createMusubi({ baseUrl: config.core.url, credential, fetch: limitedFetch(limitMs) });
}

/** For `/v1/admin/*` only: creates and deletes tenants. */
export function adminClient(limitMs = CALL_LIMIT_MS): MusubiClient {
  if (!config.core) throw new CoreError("not_configured");
  return connect(config.core.adminKey, limitMs);
}

/** For the data of the one tenant the key belongs to. */
export const tenantClient = (key: string): MusubiClient => connect(key, CALL_LIMIT_MS);

type Answer<Data> = { data?: Data; error?: unknown; response: Response };

/** The data of the answer. Any other end is a `CoreError`, except the caller's own abort. */
export async function answerOf<Data>(call: Promise<Answer<Data>>): Promise<Data> {
  let answer: Answer<Data>;
  try {
    answer = await call;
  } catch (error) {
    throw asCoreError(error);
  }
  if (!answer.response.ok) throw refusal(answer.response.status, answer.error, retryAfter(answer.response));
  return answer.data as Data;
}

/** What a failed request or stream throws, as a `CoreError`; an unrelated error stays as it is. */
export function asCoreError(error: unknown): unknown {
  if (error instanceof StreamError) return refusal(error.status, error.body, error.retryAfter);
  if (!(error instanceof Error)) return error;
  if (error.name === "TimeoutError") return new CoreError("timeout", undefined, { cause: error });
  // `fetch` reports a refused, unresolved or cut connection as a TypeError.
  if (error instanceof TypeError && /fetch failed|terminated/.test(error.message)) return new CoreError("unreachable", undefined, { cause: error });
  if (error instanceof SyntaxError) return new CoreError("bad_answer", undefined, { cause: error });
  return error;
}

function refusal(status: number, body: unknown, retryAfterSeconds: number | undefined) {
  const { error, message } = (typeof body === "object" && body !== null ? body : {}) as { error?: unknown; message?: unknown };
  return new CoreError(
    typeof error === "string" ? error : `http_${status}`,
    typeof message === "string" ? message : undefined,
    { status, retryAfterSeconds },
  );
}
