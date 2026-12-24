import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { rememberProviderLink, useConnections, useProviderLinkReturn } from "./connections";

afterEach(() => {
  vi.unstubAllGlobals();
  window.sessionStorage.clear();
});

it.each([200, 400])("OAuth return sends the marked provider through the real resource and handles HTTP %i", async (status) => {
  const fetch = vi.fn(async () => new Response(status === 200 ? "OK" : JSON.stringify({ error: "Import failed" }), {
    status, headers: { "content-type": status === 200 ? "text/plain" : "application/json" },
  }));
  vi.stubGlobal("fetch", fetch);
  rememberProviderLink("microsoft");
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  const { result, rerender } = renderHook(({ userId }) => useProviderLinkReturn(userId), { wrapper, initialProps: { userId: "anonymous" } });
  expect(fetch).not.toHaveBeenCalled();
  rerender({ userId: "owner" });
  await waitFor(() => expect(result.current.importing).toBe(false));
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch.mock.calls[0]).toEqual([
    "/api/v1/users/connections/sync",
    expect.objectContaining({ method: "POST", body: JSON.stringify({ provider: "microsoft" }), credentials: "include" }),
  ]);
  expect(result.current.error).toBe(status === 200 ? undefined : "Import failed");
  rerender({ userId: "owner" });
  expect(fetch).toHaveBeenCalledTimes(1);
  client.clear();
});


it.each([200, 503])("manual refresh reconciles owner caches after HTTP %i and retires busy observations", async status => {
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const fetch = vi.fn(async () => {
    await gate;
    return new Response(status === 200 ? "OK" : JSON.stringify({ error: "Provider unavailable" }), {
      status, headers: { "content-type": status === 200 ? "text/plain" : "application/json" },
    });
  });
  vi.stubGlobal("fetch", fetch);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const origin = window.location.origin;
  client.setQueryData(["server-capabilities", origin], { syncProviders: ["google"] });
  const ownerKeys = ["calendars", "events", "tasks"].map(kind => [kind, origin, "owner"]);
  for (const key of ownerKeys) client.setQueryData(key, ["old"]);
  const otherKey = ["calendars", origin, "other"];
  client.setQueryData(otherKey, ["untouched"]);
  const sourcesKey = ["availability", origin, "owner", "sources"];
  const intervalsKey = ["availability", origin, "owner", "intervals", "old"];
  client.setQueryData(sourcesKey, { sources: [] });
  client.setQueryData(intervalsKey, { sources: [{ status: "available" }] });
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  const { result } = renderHook(() => useConnections("owner"), { wrapper });
  let pending!: Promise<unknown>;
  act(() => { pending = result.current.refreshConnectedCalendars().catch(error => error); });
  await waitFor(() => expect(result.current.refreshing).toBe(true));
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  expect(client.getQueryData(intervalsKey)).toBeUndefined();
  expect(fetch.mock.calls[0]).toEqual([
    "/api/v1/users/connections/sync",
    expect.objectContaining({ method: "POST", body: "{}", credentials: "include" }),
  ]);
  await act(async () => { finish(); await pending; });
  await waitFor(() => expect(result.current.refreshing).toBe(false));
  for (const key of ownerKeys) expect(client.getQueryState(key)?.isInvalidated).toBe(true);
  expect(client.getQueryData(sourcesKey)).toBeUndefined();
  expect(client.getQueryState(otherKey)?.isInvalidated).toBe(false);
  client.clear();
});

it.each([
  ["each calendar it still has was read", ["Work", "Home"], true, undefined],
  ["a calendar it no longer has stays", ["Home"], true, ["Work"]],
  ["calendars not fetched after the read prove nothing", ["Work", "Home"], false, ["Work"]],
] as const)("Try again of a CalDAV account: %s", async (_case, names, fetched, left) => {
  const fetch = vi.fn(async () => new Response("OK", { status: 200, headers: { "content-type": "text/plain" } }));
  vi.stubGlobal("fetch", fetch);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const origin = window.location.origin;
  const calendarsKey = ["calendars", origin, "owner"];
  const calendar = (name: string) => ({ id: name, name, color: "#7A8BA3", creatorID: "owner", members: [], provider: "caldav", accountId: "account-1" });
  client.setQueryData(calendarsKey, [calendar("Work"), calendar("Home")]);
  client.setQueryData(["server-capabilities", origin], { syncProviders: ["caldav"] });
  // The calendars the page shows, fetched again after the read.
  const calendars = vi.fn(async () => {
    if (!fetched) throw new Error("offline");
    return names.map(calendar);
  });
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  const { result } = renderHook(() => {
    useQuery({ queryKey: calendarsKey, queryFn: calendars, staleTime: Infinity });
    return useConnections("owner");
  }, { wrapper });
  const account = { id: "account-1", readCalendars: 1, unreadCalendars: [{ name: "Work", code: "failed" as const, reason: "Musubi could not read it." }] };
  let answer: unknown;
  await act(async () => { answer = await result.current.checkCaldavUnread(account); });
  expect(fetch.mock.calls).toEqual([[
    "/api/v1/users/connections/sync",
    expect.objectContaining({ method: "POST", body: JSON.stringify({ provider: "caldav", accountId: "account-1" }) }),
  ]]);
  expect(calendars).toHaveBeenCalled();
  expect(answer).toEqual({ left: left && { id: "account-1", readCalendars: 1, unreadCalendars: [{ name: "Work", code: "failed" as const, reason: "Musubi could not read it." }] } });
  client.clear();
});

it.each([
  ["a failed calendar is left", [{ name: "Work", code: "failed" as const, reason: "Musubi could not read it." }], true],
  ["only a calendar Musubi may not read is left", [{ name: "Team", code: "not_allowed" as const, reason: "Musubi is not allowed to read it." }], false],
  ["a code this page does not know counts as failed", [{ name: "Team", code: "unknown" as const, reason: "Musubi is not allowed to read it." }], true],
] as const)("Try again of a CalDAV account answered with its calendars: %s", async (_case, unreadCalendars, failed) => {
  const connectedAccount = { id: "account-1", readCalendars: 1, unreadCalendars };
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "Not read.", connectedAccount }), { status: 400, headers: { "content-type": "application/json" } })));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(["server-capabilities", window.location.origin], { syncProviders: ["caldav"] });
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  const { result } = renderHook(() => useConnections("owner"), { wrapper });
  const asked = { id: "account-1", readCalendars: 0, unreadCalendars: [{ name: "Work", code: "failed" as const, reason: "Musubi could not read it." }, { name: "Team", code: "not_allowed" as const, reason: "Musubi is not allowed to read it." }] };
  let answer: { left?: unknown; failed?: boolean; error?: unknown } = {};
  await act(async () => { answer = await result.current.checkCaldavUnread(asked); });
  expect(answer.left).toEqual(connectedAccount);
  expect(answer.failed).toBe(failed);
  expect(answer.error instanceof Error).toBe(failed);
  // Another account's list, or none, is no answer for this one.
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "Not read.", connectedAccount: { ...connectedAccount, id: "account-2" } }), { status: 400, headers: { "content-type": "application/json" } })));
  await act(async () => { await expect(result.current.checkCaldavUnread(asked)).rejects.toThrow("Not read."); });
  client.clear();
});
