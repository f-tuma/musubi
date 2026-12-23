import { beforeEach, describe, expect, it, vi } from "vitest";
// The router's own href resolver, so the tests see the path it will navigate to.
import { resolveHref } from "expo-router/build/link/href";
import { inviteTokenFromParam, parsePendingInvite, pendingInviteHref, rememberPendingInvite, takePendingInviteHref } from "./pendingInvite";

const store = vi.hoisted(() => new Map<string, string>());
vi.mock("expo-secure-store", () => ({
  getItemAsync: async (key: string) => store.get(key) ?? null,
  setItemAsync: async (key: string, value: string) => { store.set(key, value); },
  deleteItemAsync: async (key: string) => { store.delete(key); },
}));

const KEY = "musubi_pending_invite";
const TOKEN = "0190c3b2-7d7e-7a1c-9f3e-5b2a4c6d8e0f";

// Values an invite link or stored state can carry that are not a token the
// server issues. The dot segments matter most: the router reads `/invite/..`
// as the home screen.
const NOT_TOKENS = [
  "",
  ".",
  "..",
  "%2e",
  "%2E%2E",
  "..%2f",
  "%2e%2e%2fdebug",
  "../debug",
  "a/../../(tabs)/settings",
  `${TOKEN}/..`,
  `${TOKEN}%2f..`,
  `${TOKEN}?afterAuth=0`,
  `${TOKEN}#/debug`,
  ` ${TOKEN}`,
  "/debug",
  "https://evil.test/",
  "abc",
  "not-hex-zzzzzzzzzzzzzzzzzzzz",
  "a".repeat(65),
];

beforeEach(() => {
  store.clear();
  vi.restoreAllMocks();
});

describe("inviteTokenFromParam", () => {
  it("reads the token of an invite link", () => {
    expect(inviteTokenFromParam(TOKEN)).toBe(TOKEN);
    expect(inviteTokenFromParam([TOKEN])).toBe(TOKEN);
    expect(inviteTokenFromParam(TOKEN.toUpperCase())).toBe(TOKEN.toUpperCase());
  });

  it.each(NOT_TOKENS)("refuses %j", (value) => {
    expect(inviteTokenFromParam(value)).toBeNull();
    expect(inviteTokenFromParam([value, TOKEN])).toBeNull();
  });

  it("refuses a missing token", () => {
    expect(inviteTokenFromParam(undefined)).toBeNull();
    expect(inviteTokenFromParam([])).toBeNull();
  });
});

describe("parsePendingInvite", () => {
  it("reads a token with and without a server", () => {
    expect(parsePendingInvite(JSON.stringify({ token: TOKEN }))).toEqual({ token: TOKEN });
    expect(parsePendingInvite(JSON.stringify({ token: TOKEN, server: "https://origin.test" })))
      .toEqual({ token: TOKEN, server: "https://origin.test" });
  });

  it("keeps only the token and the server", () => {
    expect(parsePendingInvite(JSON.stringify({ token: TOKEN, pathname: "/debug", afterAuth: "0" })))
      .toEqual({ token: TOKEN });
  });

  it.each([
    ["not JSON", "{"],
    ["null", "null"],
    ["a string", '"/debug"'],
    ["no token", "{}"],
    ["a token that is not a string", JSON.stringify({ token: [TOKEN] })],
    ["a server that is not a string", JSON.stringify({ token: TOKEN, server: { href: "/debug" } })],
  ])("refuses %s", (_name, raw) => {
    expect(() => parsePendingInvite(raw)).toThrow();
  });

  it.each(NOT_TOKENS)("refuses the token %j", (token) => {
    expect(() => parsePendingInvite(JSON.stringify({ token }))).toThrow();
  });
});

describe("pendingInviteHref", () => {
  it("opens the invite route and marks it as restored after sign-in", () => {
    const href = pendingInviteHref({ token: TOKEN, server: "https://origin.test/x?y=1" });
    expect(href).toEqual({
      pathname: "/invite/[token]",
      params: { token: TOKEN, server: "https://origin.test/x?y=1", afterAuth: "1" },
    });
    expect(resolveHref(href)).toBe(`/invite/${TOKEN}?server=https%3A%2F%2Forigin.test%2Fx%3Fy%3D1&afterAuth=1`);
  });
});

describe("takePendingInviteHref", () => {
  it("returns the remembered invite once", async () => {
    await rememberPendingInvite({ token: TOKEN, server: "https://origin.test" });

    expect(await takePendingInviteHref()).toEqual({
      pathname: "/invite/[token]",
      params: { token: TOKEN, server: "https://origin.test", afterAuth: "1" },
    });
    expect(await takePendingInviteHref()).toBeNull();
  });

  it("returns nothing when no invite is pending", async () => {
    expect(await takePendingInviteHref()).toBeNull();
  });

  it.each(["{", '{"token":""}', '{"token":"."}', '{"token":".."}', '{"token":"%2e%2e"}'])("reports and drops the stored invite %s", async (raw) => {
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    store.set(KEY, raw);

    expect(await takePendingInviteHref()).toBeNull();
    expect(warned).toHaveBeenCalledOnce();
    expect(store.has(KEY)).toBe(false);
  });
});
