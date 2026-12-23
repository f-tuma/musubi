import { USER_CHECKED_HEADER } from "@musubi/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { apiRequest } from "./http";
import type * as keys from "./query-keys";
import { getServerOrigin } from "./query-keys";
import { forgetUserCheck, serverChecksUser } from "./user-check";

vi.mock("./query-keys", async (original) => {
  const actual = await original<typeof keys>();
  return { ...actual, getServerOrigin: vi.fn(actual.getServerOrigin) };
});

type Answer = (requestId: string) => Response | Promise<Response>;
const current: Answer = (id) => new Response("{}", { headers: { [USER_CHECKED_HEADER]: id } });
const older: Answer = () => new Response("{}");

function answerWith(answer: Answer) {
  vi.stubGlobal("fetch", (_path: string, init: RequestInit) => {
    init.signal?.throwIfAborted();
    return Promise.resolve(answer(new Headers(init.headers).get("x-request-id")!));
  });
}
const ask = (path: `/api/${string}` = "/api/v1/tasks", signal?: AbortSignal) => apiRequest(path, { responseSchema: z.unknown(), signal }).catch(() => undefined);

beforeEach(async () => {
  forgetUserCheck();
  answerWith(current);
  await ask();
});
afterEach(() => {
  vi.mocked(getServerOrigin).mockReset().mockImplementation(() => window.location.origin);
  vi.unstubAllGlobals();
});

describe("a server that checks the user", () => {
  it("is known by its answer", () => {
    expect(serverChecksUser()).toBe(true);
  });

  it.each<[string, Answer]>([
    ["an answer without the word", older],
    ["an answer the browser kept", () => new Response("{}", { headers: { [USER_CHECKED_HEADER]: "an-earlier-request" } })],
    ["a gateway that found no server", () => new Response("", { status: 502 })],
    ["a lost answer", () => Promise.reject(new TypeError("Failed to fetch"))],
    ["an answer that broke off", (id) => new Response(new ReadableStream({ start(stream) { stream.error(new TypeError("Body disconnected")); } }), { headers: { [USER_CHECKED_HEADER]: id } })],
  ])("is no longer known after %s", async (_name, answer) => {
    answerWith(answer);
    await ask();
    expect(serverChecksUser()).toBe(false);
  });

  it("is no longer known when the network is back", () => {
    window.dispatchEvent(new Event("online"));
    expect(serverChecksUser()).toBe(false);
  });

  it("is known for its own address only", () => {
    vi.mocked(getServerOrigin).mockReturnValue("https://elsewhere.example");
    expect(serverChecksUser()).toBe(false);
  });

  it("stays known after a request that was given up and after a public answer", async () => {
    await ask("/api/v1/tasks", AbortSignal.abort());
    expect(serverChecksUser()).toBe(true);
    answerWith(older);
    await ask("/api/v1/server");
    expect(serverChecksUser()).toBe(true);
  });

  it("is not proven by an answer to a request from before the loss", async () => {
    let answer!: () => void;
    answerWith((id) => new Promise((resolve) => { answer = () => resolve(new Response("{}", { headers: { [USER_CHECKED_HEADER]: id } })); }));
    const early = ask();
    forgetUserCheck();
    answer();
    await early;
    expect(serverChecksUser()).toBe(false);
  });
});
