import { beforeEach, describe, expect, it, vi } from "vitest";
// The router's own href resolver, so the tests see the path it will navigate to.
import { resolveHref } from "expo-router/build/link/href";
import { parsePendingInvite, pendingInviteHref, rememberPendingInvite, takePendingInviteHref } from "./pendingInvite";

const store = vi.hoisted(() => new Map<string, string>());
vi.mock("expo-secure-store", () => ({
  getItemAsync: async (key: string) => store.get(key) ?? null,
  setItemAsync: async (key: string, value: string) => { store.set(key, value); },
  deleteItemAsync: async (key: string) => { store.delete(key); },
}));

const KEY = "musubi_pending_invite";

beforeEach(() => {
  store.clear();
  vi.restoreAllMocks();
});

describe("parsePendingInvite", () => {
  it("reads a token with and without a server", () => {
    expect(parsePendingInvite('{"token":"abc"}')).toEqual({ token: "abc" });
    expect(parsePendingInvite('{"token":"abc","server":"https://origin.test"}'))
      .toEqual({ token: "abc", server: "https://origin.test" });
  });

  it("keeps only the token and the server", () => {
    expect(parsePendingInvite('{"token":"abc","pathname":"/debug","afterAuth":"0"}')).toEqual({ token: "abc" });
  });

  it.each([
    ["not JSON", "{"],
    ["null", "null"],
    ["a string", '"/debug"'],
    ["no token", "{}"],
    ["an empty token", '{"token":""}'],
    ["a token that is not a string", '{"token":["a"]}'],
    ["a server that is not a string", '{"token":"abc","server":{"href":"/debug"}}'],
  ])("refuses %s", (_name, raw) => {
    expect(() => parsePendingInvite(raw)).toThrow();
  });
});

describe("pendingInviteHref", () => {
  it("opens the invite route and marks it as restored after sign-in", () => {
    const href = pendingInviteHref({ token: "abc", server: "https://origin.test/x?y=1" });
    expect(href).toEqual({
      pathname: "/invite/[token]",
      params: { token: "abc", server: "https://origin.test/x?y=1", afterAuth: "1" },
    });
    expect(resolveHref(href)).toBe("/invite/abc?server=https%3A%2F%2Forigin.test%2Fx%3Fy%3D1&afterAuth=1");
  });

  it.each([
    "../debug",
    "a/../../(tabs)/settings",
    "abc?afterAuth=0&server=https://evil.test",
    "abc#/debug",
    "/debug",
    "https://evil.test/",
  ])("keeps the token %s inside the invite route", (token) => {
    const resolved = new URL(resolveHref(pendingInviteHref({ token })), "app://musubi");
    expect(resolved.pathname).toBe(`/invite/${encodeURIComponent(token)}`);
    expect(resolved.pathname.split("/")).toHaveLength(3);
    expect([...resolved.searchParams]).toEqual([["afterAuth", "1"]]);
    expect(resolved.hash).toBe("");
  });
});

describe("takePendingInviteHref", () => {
  it("returns the remembered invite once", async () => {
    await rememberPendingInvite({ token: "abc", server: "https://origin.test" });

    expect(await takePendingInviteHref()).toEqual({
      pathname: "/invite/[token]",
      params: { token: "abc", server: "https://origin.test", afterAuth: "1" },
    });
    expect(await takePendingInviteHref()).toBeNull();
  });

  it("returns nothing when no invite is pending", async () => {
    expect(await takePendingInviteHref()).toBeNull();
  });

  it("reports and drops a stored invite it cannot read", async () => {
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    store.set(KEY, '{"token":""}');

    expect(await takePendingInviteHref()).toBeNull();
    expect(warned).toHaveBeenCalledOnce();
    expect(store.has(KEY)).toBe(false);
  });
});
