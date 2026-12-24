import { QueryClient, QueryClientProvider, QueryObserver } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { USER_CHECKED_HEADER } from "@musubi/types";
import { afterEach, expect, it, vi } from "vitest";
import { authClient, notifyAuthExpired } from "~/auth/auth-client";
import { refreshServerData, useServerStream } from "./realtime";
import { getServerOrigin, queryKeys } from "./query-keys";
import { expectUserCheck, serverChecksUser } from "./user-check";

vi.mock("~/auth/auth-client", () => ({
  authClient: { getSession: vi.fn(async () => ({ data: null, error: null })) },
  notifyAuthExpired: vi.fn(),
}));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
it("refreshes delivery after reconnect and external sync only for the current owner", async () => {
  const streams: FakeSource[] = [];
  class FakeSource {
    onmessage?: (message: { data: string }) => void;
    onopen?: () => void;
    onerror?: () => void;
    close = vi.fn();
    constructor() {
      streams.push(this);
    }
  }
  vi.stubGlobal("EventSource", FakeSource);
  const client = new QueryClient();
  const own = [
    ...queryKeys.delivery(getServerOrigin(), "owner"),
    "event",
    "saved",
  ];
  const other = [
    ...queryKeys.delivery(getServerOrigin(), "other"),
    "event",
    "saved",
  ];
  const ownCalendars = queryKeys.calendars(getServerOrigin(), "owner");
  const ownTasks = queryKeys.tasks(getServerOrigin(), "owner");
  const otherTasks = queryKeys.tasks(getServerOrigin(), "other");
  const otherCalendars = queryKeys.calendars(getServerOrigin(), "other");
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const { unmount } = renderHook(() => useServerStream("owner"), { wrapper });
  for (const trigger of [
    () => streams[0].onopen?.(),
    () =>
      streams[0].onmessage?.({
        data: JSON.stringify({ type: "external_sync" }),
      }),
  ]) {
    client.setQueryData(ownTasks, []);
    client.setQueryData(otherTasks, []);
    client.setQueryData(ownCalendars, []);
    client.setQueryData(otherCalendars, []);
    client.setQueryData(own, "old");
    client.setQueryData(other, "other");
    act(trigger);
    await waitFor(() =>
      expect(client.getQueryState(own)?.isInvalidated).toBe(true),
    );
    expect(client.getQueryState(other)?.isInvalidated).toBe(false);
    expect(client.getQueryState(ownTasks)?.isInvalidated).toBe(true);
    expect(client.getQueryState(otherTasks)?.isInvalidated).toBe(false);
    expect(client.getQueryState(ownCalendars)?.isInvalidated).toBe(true);
    expect(client.getQueryState(otherCalendars)?.isInvalidated).toBe(false);
  }
  unmount();
  expect(streams[0].close).toHaveBeenCalled();
  client.clear();
});

it("reads the events again once a server that died is back, so a message it never sent is not missed", async () => {
  const streams: { onerror?: () => void; onopen?: () => void }[] = [];
  vi.stubGlobal("EventSource", class {
    onerror?: () => void;
    onopen?: () => void;
    close = vi.fn();
    constructor() { streams.push(this); }
  });
  vi.mocked(authClient.getSession).mockRejectedValueOnce(new TypeError("Failed to fetch"));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  let saved = ["before"];
  const queryKey = ["events", getServerOrigin(), "owner", "week"];
  const stop = new QueryObserver(client, { queryKey, queryFn: async () => saved }).subscribe(() => {});
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  const { unmount } = renderHook(() => useServerStream("owner"), { wrapper });
  act(() => streams[0].onopen?.());
  await waitFor(() => expect(client.getQueryData(queryKey)).toEqual(["before"]));
  await waitFor(() => expect(client.isFetching()).toBe(0));
  // Saved, and the server died before it told anyone.
  saved = ["before", "saved"];
  act(() => streams[0].onerror?.());
  await waitFor(() => expect(streams).toHaveLength(2), { timeout: 3_000 });
  expect(client.getQueryData(queryKey)).toEqual(["before"]);
  act(() => streams[1].onopen?.());
  await waitFor(() => expect(client.getQueryData(queryKey)).toEqual(["before", "saved"]));
  stop();
  unmount();
  client.clear();
});

it("a lost stream may mean another server, which has to say again that it checks the user", () => {
  const streams: { onerror?: () => void }[] = [];
  vi.stubGlobal("EventSource", class {
    onerror?: () => void;
    close = vi.fn();
    constructor() { streams.push(this); }
  });
  const client = new QueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  const { unmount } = renderHook(() => useServerStream("owner"), { wrapper });
  expectUserCheck("one")(new Response("{}", { headers: { [USER_CHECKED_HEADER]: "one" } }));
  expect(serverChecksUser()).toBe(true);
  act(() => streams[0].onerror?.());
  expect(serverChecksUser()).toBe(false);
  unmount();
  client.clear();
});

it.each([
  ["the check fails", { data: null, error: { status: 502 } }, 2],
  ["nobody is signed in", { data: null, error: null }, 1],
  ["the session is refused", { data: null, error: { status: 401 } }, 1],
])("a lost stream when %s", async (_, answer, opened) => {
  vi.useFakeTimers();
  vi.mocked(notifyAuthExpired).mockClear();
  vi.mocked(authClient.getSession).mockResolvedValueOnce(answer as never);
  const streams: { onerror?: () => void }[] = [];
  vi.stubGlobal("EventSource", class {
    onerror?: () => void;
    close = vi.fn();
    constructor() { streams.push(this); }
  });
  const client = new QueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  const { unmount } = renderHook(() => useServerStream("owner"), { wrapper });
  try {
    act(() => streams[0].onerror?.());
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(streams).toHaveLength(opened);
    expect(notifyAuthExpired).toHaveBeenCalledTimes(opened === 1 ? 1 : 0);
  } finally {
    unmount();
    client.clear();
    vi.useRealTimers();
  }
});

it("manual refresh waits for every source on failure and retains other accounts and cached data", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  const calendars = queryKeys.calendars(getServerOrigin(), "owner");
  const tasks = queryKeys.tasks(getServerOrigin(), "owner");
  const other = queryKeys.tasks(getServerOrigin(), "other");
  client.setQueryData(calendars, "saved calendars");
  client.setQueryData(tasks, "saved tasks");
  client.setQueryData(other, "other account");
  let release!: () => void;
  const failure = new Error("Server unavailable");
  const calendarObserver = new QueryObserver(client, { queryKey: calendars, queryFn: async () => { throw failure; } });
  const taskObserver = new QueryObserver(client, { queryKey: tasks, queryFn: () => new Promise<string>(resolve => { release = () => resolve("fresh tasks"); }) });
  const stops = [calendarObserver.subscribe(() => {}), taskObserver.subscribe(() => {})];
  let settled = false;
  const refresh = refreshServerData(client, "owner").catch(error => { settled = true; return error; });
  await waitFor(() => expect(client.getQueryState(calendars)?.error).toBe(failure));
  expect(settled).toBe(false);
  expect(client.getQueryData(calendars)).toBe("saved calendars");
  expect(client.getQueryData(tasks)).toBe("saved tasks");
  expect(client.getQueryState(other)?.isInvalidated).toBe(false);
  release();
  expect(await refresh).toBe(failure);
  expect(client.getQueryData(tasks)).toBe("fresh tasks");
  stops.forEach(stop => stop());
  client.clear();
});
