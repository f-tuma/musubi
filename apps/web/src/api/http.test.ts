import { z } from "zod";
import { CLIENT_VERSION_HEADER, PRODUCT_VERSION, SESSION_USER_CHANGED_CODE, type Calendar } from "@musubi/types";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AUTH_EXPIRED_EVENT } from "~/auth/auth-client";
import { ApiError, ApiResponseError, apiRawBodyRequest, apiRequest, apiTextRequest } from "./http";
import { getEventMutationError } from "~/calendar/event-permissions";
import { needsReload } from "./failed-read";
import { isUnreachableError } from "./online-status";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("apiRequest", () => {
  it.each([10 * 60_000, -10 * 60_000])("measures the wait of a busy calendar account on this clock when the server's shows %i ms more", async (ahead) => {
    const serverNow = Math.floor((Date.now() + ahead) / 1000) * 1000;
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({
      code: "provider-busy", error: "Calendar writing is temporarily unavailable. No changes were saved. Try again shortly.",
      localCommitted: false, retryAt: new Date(serverNow + 60_000).toISOString(),
    }), { status: 503, headers: { "content-type": "application/json", date: new Date(serverNow).toUTCString() } })));
    const failure = await apiRequest("/api/v1/events", { method: "PATCH", body: {}, responseSchema: z.unknown() }).catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: "provider-busy", retryAt: undefined, status: 503 });
    const waits = (failure as { accountRetryAt: number }).accountRetryAt - Date.now();
    expect(waits).toBeGreaterThan(59_000);
    expect(waits).toBeLessThanOrEqual(61_000);
  });

  it.each([401, 403])("retains HTTP %s when its response body fails", async (status) => {
    const expired = vi.fn();
    window.addEventListener(AUTH_EXPIRED_EVENT, expired);
    try {
      for (const failure of [new TypeError("Body disconnected"), new DOMException("Body timed out", "TimeoutError")]) {
        vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => new Response(
          new ReadableStream({ start(controller) { controller.error(failure); } }),
          { status, headers: { "x-request-id": "headers-survive" } },
        )));
        const requests = [
          () => apiRequest("/api/v1/test", { responseSchema: z.unknown() }),
          () => apiRawBodyRequest("/api/v1/test", { body: "fixture", contentType: "text/plain", responseSchema: z.unknown() }),
          () => apiTextRequest("/api/v1/test"),
        ];
        for (const request of requests) {
          await expect(request()).rejects.toMatchObject({ status, requestId: "headers-survive" });
        }
      }
      expect(expired).toHaveBeenCalledTimes(status === 401 ? 6 : 0);
    } finally {
      window.removeEventListener(AUTH_EXPIRED_EVENT, expired);
    }
  });

  it.each(["unsupported", "denied", "unknown"] as const)("preserves the server capability reason %s through event feedback", async (reason) => {
    const message = `Event writing is ${reason}. No changes were saved.`;
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({
      error: message, reason, capability: "event-write", requestId: "k04-request",
    }), { status: 403 })));
    try {
      await apiRequest("/api/v1/events", { method: "PUT", body: {}, responseSchema: z.unknown() });
      throw new Error("Expected refusal");
    } catch (error) {
      expect(error).toMatchObject({ reason, message });
      expect(getEventMutationError(error, "update")).toEqual({ message, requestId: "k04-request" });
    }
  });

  it("says an event is gone instead of blaming its provider", () => {
    const google = { id: "c", name: "Work", color: "red", provider: "google" } as Calendar;
    const missing = new ApiError("Event not found...", 404, "request-404");
    for (const action of ["update", "delete"] as const)
      expect(getEventMutationError(missing, action, google)).toEqual({
        message: "This event is no longer available. Reload the calendar.",
        requestId: "request-404",
      });
  });

  it("sends first-party credentials and validates successful data", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ value: 3 }), {
        headers: { "x-request-id": "request-success" },
        status: 200,
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      apiRequest("/api/v1/test", {
        responseSchema: z.object({ value: z.number() }),
      }),
    ).resolves.toEqual({ value: 3 });

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/v1/test",
      expect.objectContaining({ credentials: "include" }),
    );
    const headers = new Headers(fetchMock.mock.calls[0]![1].headers);
    expect(headers.get("x-request-id")).toBeTruthy();
    expect(headers.get(CLIENT_VERSION_HEADER)).toBe(PRODUCT_VERSION);
  });

  it("versions raw uploads and ICS exports without changing their bodies", async () => {
    const fetchMock = vi.fn().mockImplementation(async () => new Response("{}"));
    vi.stubGlobal("fetch", fetchMock);
    await apiRawBodyRequest("/api/v1/calendars/import", { body: "BEGIN:VCALENDAR", contentType: "text/calendar", responseSchema: z.object({}) });
    await apiTextRequest("/api/v1/calendars/home/export");
    for (const [, init] of fetchMock.mock.calls) {
      expect(new Headers(init.headers).get(CLIENT_VERSION_HEADER)).toBe(PRODUCT_VERSION);
    }
    expect(fetchMock.mock.calls[0]?.[1].body).toBe("BEGIN:VCALENDAR");
  });

  it("preserves upgrade refusal without expiring a session or discarding a draft", async () => {
    const expired = vi.fn();
    window.addEventListener(AUTH_EXPIRED_EVENT, expired);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({
      error: "ClientUpgradeRequired", message: "Update Musubi. Your open draft has not been submitted.",
    }), { status: 426 })));
    await expect(apiRequest("/api/v1/events", { responseSchema: z.unknown() })).rejects.toMatchObject({ status: 426, message: "Update Musubi. Your open draft has not been submitted." });
    expect(expired).not.toHaveBeenCalled();
    window.removeEventListener(AUTH_EXPIRED_EVENT, expired);
  });

  it("preserves the server request ID and emits the auth transition on 401", async () => {
    const onExpired = vi.fn();
    window.addEventListener(AUTH_EXPIRED_EVENT, onExpired);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            error: "Unauthorized",
            requestId: "request-401",
          }),
          { status: 401 },
        ),
      ),
    );

    const promise = apiRequest("/api/v1/test", {
      responseSchema: z.unknown(),
    });

    await expect(promise).rejects.toMatchObject({
      requestId: "request-401",
      status: 401,
    });
    expect(onExpired).toHaveBeenCalledOnce();
    window.removeEventListener(AUTH_EXPIRED_EVENT, onExpired);
  });

  it("has the session read again when it belongs to somebody else", async () => {
    const onExpired = vi.fn();
    window.addEventListener(AUTH_EXPIRED_EVENT, onExpired);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({
      code: SESSION_USER_CHANGED_CODE, error: "You are signed in to another account. No changes were saved.", localCommitted: false,
    }), { status: 412 })));
    await expect(apiRequest("/api/v1/events", { responseSchema: z.unknown() })).rejects.toMatchObject({ code: SESSION_USER_CHANGED_CODE, status: 412 });
    expect(onExpired).toHaveBeenCalledOnce();
    window.removeEventListener(AUTH_EXPIRED_EVENT, onExpired);
  });

  it("distinguishes an invalid success payload from an API error", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ value: "wrong" }), {
          headers: { "x-request-id": "request-schema" },
          status: 200,
        }),
      ),
    );

    await expect(
      apiRequest("/api/v1/test", {
        responseSchema: z.object({ value: z.number() }),
      }),
    ).rejects.toBeInstanceOf(ApiResponseError);
  });

  const requests = (responseSchema: z.ZodType<unknown>) => [
    () => apiRequest("/api/v1/test", { responseSchema }),
    () => apiRawBodyRequest("/api/v1/test", { body: "fixture", contentType: "text/plain", responseSchema }),
  ];
  const page = "<!doctype html><title>Sign in to the network</title>";

  it.each([
    ["a page of the network", page, z.object({ value: z.number() })],
    ["a page of the network for a write that returns nothing", page, z.void()],
    ["a page of the network for a write whose answer is not read", page, z.unknown()],
    ["JSON that broke off", '{"value":', z.object({ value: z.number() })],
    ["nothing where data belongs", "", z.object({ value: z.number() })],
  ])("takes %s for a failed connection", async (_name, body, schema) => {
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => new Response(body)));
    for (const request of requests(schema)) {
      const error = await request().then(() => undefined, (cause: unknown) => cause);
      expect(error).toBeInstanceOf(TypeError);
      expect(isUnreachableError(error)).toBe(true);
      expect(needsReload(error)).toBe(false);
    }
  });

  it.each(["", "OK"])("takes %j for the end of a write that returns nothing", async (body) => {
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => new Response(body)));
    for (const request of [...requests(z.void()), ...requests(z.unknown())]) await expect(request()).resolves.toBeUndefined();
  });

  it.each([401, 403, 404, 426, 502])("retains HTTP %s of a page", async (status) => {
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => new Response(page, { status })));
    for (const request of requests(z.unknown())) await expect(request()).rejects.toMatchObject({ name: "ApiError", status });
  });

  it("uses the current API error envelope", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({ error: "No access", requestId: "request-403" }),
          { status: 403 },
        ),
      ),
    );

    await expect(
      apiRequest("/api/v1/test", { responseSchema: z.unknown() }),
    ).rejects.toBeInstanceOf(ApiError);
  });
});

it("retains only an explicit organizer pre-admission rejection signal", async () => {
  for (const extra of [{ organizerAdmissionRejected: true }, {}]) {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: "Check guests", ...extra }), { status: 400, headers: { "Content-Type": "application/json" } })));
    await expect(apiRequest("/api/v1/provider-organizer", { method: "POST", body: {}, responseSchema: z.object({}) })).rejects.toMatchObject({ organizerAdmissionRejected: extra.organizerAdmissionRejected });
  }
});
