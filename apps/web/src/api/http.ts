import { z } from "zod";
import {
  CLIENT_VERSION_HEADER,
  PRODUCT_VERSION,
  EventMutationFailureSchema,
  EventMutationError,
  TaskMutationError,
  TaskMutationFailureSchema,
  SESSION_USER_CHANGED_CODE,
  type EventWriteReason,
} from "@musubi/types";
import { notifyAuthExpired } from "~/auth/auth-client";
import { signedInAnswer } from "~/auth/session-signal";
import { jsonAnswer } from "./json-answer";
import { expectUserCheck, forgetUserCheck } from "./user-check";

const ApiErrorEnvelopeSchema = z.object({
  error: z.string(),
  organizerAdmissionRejected: z.literal(true).optional(),
  message: z.string().optional(),
  requestId: z.string().optional(),
  reason: z.enum(["unsupported", "denied", "unknown"]).optional(),
});

type RequestOptions<T> = {
  body?: unknown;
  headers?: HeadersInit;
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  responseSchema: z.ZodType<T>;
  signal?: AbortSignal;
  timeoutMs?: number;
};

type RawJsonRequestOptions<T> = {
  body: string;
  contentType: string;
  responseSchema: z.ZodType<T>;
  signal?: AbortSignal;
  timeoutMs?: number;
};

type RawBodyRequestOptions<T> = {
  body: BodyInit;
  contentType: string;
  method?: "POST" | "PUT";
  responseSchema: z.ZodType<T>;
  signal?: AbortSignal;
  timeoutMs?: number;
};

export class ApiError extends Error {
  readonly requestId?: string;
  readonly status: number;

  constructor(
    message: string,
    status: number,
    requestId?: string,
    readonly reason?: EventWriteReason,
    readonly organizerAdmissionRejected?: boolean,
    /** When the server asked to be tried again, in epoch milliseconds. */
    readonly retryAt?: number,
    /** The parsed answer, for a caller that reads an optional part of it. */
    readonly body?: unknown,
  ) {
    super(message);
    this.name = "ApiError";
    this.requestId = requestId;
    this.status = status;
  }
}

export class ApiResponseError extends Error {
  readonly requestId?: string;

  constructor(requestId?: string) {
    super("The server returned data the web app could not read.");
    this.name = "ApiResponseError";
    this.requestId = requestId;
  }
}

function requestId() {
  return globalThis.crypto?.randomUUID?.() ?? `web-${Date.now().toString(36)}`;
}

/** The only public address read here; its answer says nothing about sessions. */
const PUBLIC_PATH = "/api/v1/server";

async function send(path: `/api/${string}`, init: RequestInit & { headers: Headers }, signal?: AbortSignal) {
  const id = requestId();
  init.headers.set("x-request-id", id);
  init.headers.set(CLIENT_VERSION_HEADER, PRODUCT_VERSION);
  const checked = path === PUBLIC_PATH ? undefined : expectUserCheck(id);
  try {
    const response = await fetch(path, { ...init, credentials: "include" });
    checked?.(response);
    return response;
  } catch (error) {
    // A request the caller gave up says nothing about the server.
    if (!signal?.aborted) forgetUserCheck();
    throw error;
  }
}

function responseRequestId(response: Response, body: unknown) {
  const parsed = ApiErrorEnvelopeSchema.safeParse(body);
  return parsed.success
    ? (parsed.data.requestId ??
        response.headers.get("x-request-id") ??
        undefined)
    : (response.headers.get("x-request-id") ?? undefined);
}

async function readText(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch (error) {
    forgetUserCheck();
    // Received headers remain authoritative even if the error body disconnects.
    // In particular a 401/403 must never become an offline-cache transport error.
    if (!response.ok) throwApiError(response, undefined);
    throw error;
  }
}

/** The status of a refusal counts whatever its body is. */
function refusalBody(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** How the server says only that it is done: with nothing, or with the name of the status. */
const DONE = ["", "OK"];

async function readAnswer<T>(path: string, response: Response, schema: z.ZodType<T>): Promise<T> {
  const text = await readText(response);
  if (!response.ok) throwApiError(response, refusalBody(text));

  let payload: unknown;
  if (!DONE.includes(text) || !schema.safeParse(undefined).success) {
    try {
      payload = jsonAnswer(text);
    } catch (error) {
      forgetUserCheck();
      throw error;
    }
  }
  if (path !== PUBLIC_PATH) signedInAnswer();

  const parsed = schema.safeParse(payload);
  if (!parsed.success) throw new ApiResponseError(responseRequestId(response, payload));
  return parsed.data;
}

/** `Retry-After` is a number of seconds or an HTTP date. Better Auth calls it `X-Retry-After`. */
export function retryAt(response: Response) {
  const header = (response.headers.get("retry-after") ?? response.headers.get("x-retry-after"))?.trim();
  if (!header) return undefined;
  const at = /^\d+$/.test(header) ? Date.now() + Number(header) * 1000 : Date.parse(header);
  return Number.isNaN(at) ? undefined : at;
}

/** The server's clock when it answered, from `Date`; nothing when it is missing or unreadable. */
function answeredAt(response: Response) {
  const at = Date.parse(response.headers.get("date") ?? "");
  return Number.isNaN(at) ? undefined : at;
}

function throwApiError(response: Response, payload: unknown): never {
  const task = TaskMutationFailureSchema.safeParse(payload);
  if (task.success) throw new TaskMutationError(task.data, response.status, retryAt(response));
  const mutation = EventMutationFailureSchema.safeParse(payload);
  // Another tab signed in somebody else: this one has to read the session again.
  if (mutation.success && mutation.data.code === SESSION_USER_CHANGED_CODE) notifyAuthExpired();
  if (mutation.success) throw EventMutationError.from(mutation.data, response.status, retryAt(response), answeredAt(response));
  const correlationId = responseRequestId(response, payload);
  const envelope = ApiErrorEnvelopeSchema.safeParse(payload);
  // Never `response.statusText`: it put "Internal Server Error" into sentences
  // people read ("Musubi could not delete this event. Internal Server Error"),
  // which names the HTTP layer and says nothing about what to do. The request id
  // travels with the error for whoever reads the logs.
  const message = envelope.success
    ? (envelope.data.message ?? envelope.data.error)
    : "The server did not say why.";

  if (response.status === 401) {
    notifyAuthExpired();
  }

  throw new ApiError(
    message,
    response.status,
    correlationId,
    envelope.success ? envelope.data.reason : undefined,
    response.status === 400 && envelope.success ? envelope.data.organizerAdmissionRejected : undefined,
    retryAt(response),
    payload,
  );
}

export async function apiRequest<T>(
  path: `/api/${string}`,
  {
    body,
    headers,
    method = "GET",
    responseSchema,
    signal,
    timeoutMs = 10_000,
  }: RequestOptions<T>,
): Promise<T> {
  const requestHeaders = new Headers(headers);
  requestHeaders.set("accept", "application/json");

  if (body !== undefined) {
    requestHeaders.set("content-type", "application/json");
  }

  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const combinedSignal = signal
    ? AbortSignal.any([signal, timeoutSignal])
    : timeoutSignal;

  const response = await send(path, {
    body: body === undefined ? undefined : JSON.stringify(body),
    headers: requestHeaders,
    method,
    signal: combinedSignal,
  }, signal);
  return readAnswer(path, response, responseSchema);
}

export function apiRawJsonRequest<T>(
  path: `/api/${string}`,
  options: RawJsonRequestOptions<T>,
): Promise<T> {
  return apiRawBodyRequest(path, { ...options, method: "POST" });
}

export async function apiRawBodyRequest<T>(
  path: `/api/${string}`,
  {
    body,
    contentType,
    method = "PUT",
    responseSchema,
    signal,
    timeoutMs = 30_000,
  }: RawBodyRequestOptions<T>,
): Promise<T> {
  const response = await send(path, {
    body,
    headers: new Headers({ accept: "application/json", "content-type": contentType }),
    method,
    signal: signal
      ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
      : AbortSignal.timeout(timeoutMs),
  }, signal);
  return readAnswer(path, response, responseSchema);
}

export async function apiTextRequest(
  path: `/api/${string}`,
  signal?: AbortSignal,
): Promise<string> {
  const response = await send(path, {
    headers: new Headers({ accept: "text/calendar" }),
    signal: signal
      ? AbortSignal.any([signal, AbortSignal.timeout(30_000)])
      : AbortSignal.timeout(30_000),
  }, signal);

  if (!response.ok) throwApiError(response, refusalBody(await readText(response)));
  signedInAnswer();
  return response.text();
}
