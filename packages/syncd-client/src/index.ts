// Client for the musubi-syncd HTTP API. Every route, parameter, body and
// error comes from `schema.ts`, generated from
// crates/musubi-syncd/openapi.yaml (`npm run generate`); this file adds only
// what openapi-fetch does not do: the bearer credential, the change stream
// (server-sent events) and the `Retry-After` header.

import createClient, { type Client, type ClientOptions } from "openapi-fetch";
import type { components, paths } from "./schema.js";

export type { components, paths };
export type Schemas = components["schemas"];
/** The body of every error answer: `{"error": <code>, "message": <text>, ...}`. */
export type ApiError = Schemas["Error"];
/** The `data` of one `/v1/stream` event. */
export type StreamEvent = Schemas["StreamEvent"];
/** Seconds to wait before retrying a `503` (`components.responses.Unavailable`). */
export type RetryAfter = NonNullable<components["responses"]["Unavailable"]["headers"]["Retry-After"]>;
/** The query and headers `/v1/stream` takes. */
export type StreamParams = NonNullable<paths["/v1/stream"]["get"]["parameters"]>;

export interface Options extends Omit<ClientOptions, "baseUrl" | "headers"> {
  /** The node's address, e.g. `https://sync.example.org`. */
  baseUrl: string;
  /** A tenant API key (`mk_…`), a token (`mt1.…`) or the instance admin key. */
  credential: string;
}

export interface MusubiClient extends Client<paths> {
  /**
   * The tenant's committed journal heads, as they happen. Ends without an
   * error when the node closes the stream: the token's `exp`, a revoked key
   * or a node that stops; reconnect with `since` set to the last cursor. A cut
   * connection throws the `fetch` error and `signal` throws `AbortError`, both
   * after the events that arrived whole. An answer other than `200` throws a
   * {@link StreamError}. `return()` on the generator waits for the next read
   * to finish; only `signal` stops a read that waits.
   */
  stream(params?: StreamParams, signal?: AbortSignal): AsyncGenerator<StreamEvent, void, undefined>;
}

/**
 * A `/v1/stream` request that was refused (`401`, `410`, `429`, ...). `body`
 * is the text of an answer that is not JSON, such as a proxy's `502` page.
 */
export class StreamError extends Error {
  constructor(
    readonly status: number,
    readonly body: ApiError | string | undefined,
    readonly retryAfter: RetryAfter | undefined,
  ) {
    super(`GET /v1/stream: ${status} ${typeof body === "object" ? body.error : ""}`.trimEnd());
  }
}

export function createMusubi(options: Options): MusubiClient {
  const { credential, ...rest } = options;
  const client = createClient<paths>({ ...rest, headers: { Authorization: `Bearer ${credential}` } });
  return Object.assign(client, {
    stream: (params?: StreamParams, signal?: AbortSignal) => stream(client, params, signal),
  });
}

/**
 * `Retry-After` of an answer, in whole seconds from now: sent with `503`
 * `replaying`, `projection_lagging`, `accept_backpressure` and a busy
 * delivery. The node sends seconds; an HTTP date (from a proxy) is counted
 * from the local clock. `undefined` without the header or for a value that is
 * neither.
 */
export function retryAfter(response: Response): RetryAfter | undefined {
  const value = response.headers.get("Retry-After")?.trim();
  if (value == null) return undefined;
  if (/^\d+$/.test(value)) return Number(value);
  const at = Date.parse(value);
  if (!/[a-z]/i.test(value) || Number.isNaN(at)) return undefined;
  return Math.max(0, Math.ceil((at - Date.now()) / 1000));
}

async function* stream(
  client: Client<paths>,
  params: StreamParams | undefined,
  signal: AbortSignal | undefined,
): AsyncGenerator<StreamEvent, void, undefined> {
  const { data: body, error, response } = await client.GET("/v1/stream", {
    params: params ?? {},
    parseAs: "stream",
    signal,
  });
  if (body == null) throw new StreamError(response.status, error, retryAfter(response));
  const lines = body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  let data: string[] = [];
  try {
    for (;;) {
      const { done, value } = await lines.read();
      if (done) return;
      buffer += value;
      let end: number;
      while ((end = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, end).replace(/\r$/, "");
        buffer = buffer.slice(end + 1);
        if (line === "") {
          // A blank line ends an event; keep-alive comments carry no data.
          if (data.length > 0) yield JSON.parse(data.join("\n")) as StreamEvent;
          data = [];
        } else if (line.startsWith("data:")) {
          data.push(line.slice(line.startsWith("data: ") ? 6 : 5));
        }
      }
    }
  } finally {
    // Closes the connection when the caller stops early; a no-op once it ended.
    await lines.cancel();
  }
}
