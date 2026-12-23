import { QueryClient } from "@tanstack/react-query";
import { editedEvent, SESSION_USER_CHANGED_CODE, USER_CHECKED_HEADER, type Event } from "@musubi/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { queryKeys } from "~/api/query-keys";
import { getTasks } from "~/api/resources";
import { forgetUserCheck } from "~/api/user-check";
import { authClient } from "~/auth/auth-client";
import { getEventStore, stopEventStore, type EventStore } from "./event-store";

vi.mock("~/auth/auth-client", () => ({ authClient: { getSession: vi.fn() }, notifyAuthExpired: vi.fn() }));

const saved = {
  calendars: ["home"], color: "#b3492f", creatorID: "alex", end: new Date("2026-07-08T10:00:00Z"), id: "00000000-0000-4000-8000-000000000001",
  isAllDay: false, isCanceled: false, originCalendarID: "home", organizer: "alex@example.invalid", recurrence: null, revision: 1,
  start: new Date("2026-07-08T09:00:00Z"), title: "Standup",
} as unknown as Event;

/** One server and the one session all tabs of the browser share. */
let server: { checks: boolean; reachable: boolean; savedAs: string[]; session: string };
let client: QueryClient;
let store: EventStore;

const settle = () => vi.advanceTimersByTimeAsync(0);
const rename = (title: string) => store.update(editedEvent(saved, { ...saved, title }));
const sessionReads = () => vi.mocked(authClient.getSession).mock.calls.length;

beforeEach(() => {
  vi.useFakeTimers();
  forgetUserCheck();
  window.dispatchEvent(new Event("blur"));
  server = { checks: true, reachable: true, savedAs: [], session: "alex" };
  vi.mocked(authClient.getSession).mockReset().mockImplementation(async () => ({ data: { user: { id: server.session } }, error: null }) as never);
  vi.stubGlobal("fetch", async (path: string, init: RequestInit) => {
    const sent = new Headers(init.headers);
    const headers: HeadersInit = server.checks ? { [USER_CHECKED_HEADER]: sent.get("x-request-id")! } : {};
    if (path === "/api/v1/tasks") return new Response(JSON.stringify({ tasks: [] }), { headers });
    if (init.method !== "PATCH") return new Response("", { headers, status: 503 });
    if (!server.reachable) throw new TypeError("Failed to fetch");
    if (server.checks && sent.get("x-musubi-expected-user") !== server.session) {
      return new Response(JSON.stringify({ code: SESSION_USER_CHANGED_CODE, error: "Another account.", localCommitted: false }), { headers, status: 412 });
    }
    server.savedAs.push(server.session);
    const { patch } = JSON.parse(String(init.body)) as { patch: Partial<Event> };
    return new Response(JSON.stringify({ ...saved, ...patch, revision: 2 }), { headers });
  });
  client = new QueryClient();
  client.setQueryData(queryKeys.eventRange({ calendarIds: [], end: new Date(0), filterFingerprint: "", serverOrigin: window.location.origin, start: new Date(0), userId: "alex" }), { deletedIds: [], events: [saved], serverTime: new Date() });
  store = getEventStore(client, "alex");
});
afterEach(() => {
  stopEventStore(client);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** The first attempt is lost while Alex is signed in; the change waits. */
async function waiting() {
  server.reachable = false;
  rename("Planning");
  await settle();
  server.reachable = true;
  expect(server.savedAs).toEqual([]);
}
async function repeat() {
  store.resume();
  await settle();
  await vi.advanceTimersByTimeAsync(120_000);
}

describe("a waiting change and the account of the browser", () => {
  it("needs no session check with a server that checks the user", async () => {
    await getTasks();
    rename("Planning");
    await settle();
    expect(server.savedAs).toEqual(["alex"]);
    expect(sessionReads()).toBe(0);
  });

  it("asks a server that has not said so once until the tab loses the focus", async () => {
    server.checks = false;
    await getTasks();
    rename("Planning");
    await settle();
    rename("Retro");
    await settle();
    expect(server.savedAs).toEqual(["alex", "alex"]);
    expect(sessionReads()).toBe(1);
  });

  it.each([
    ["checks the user", () => {}],
    ["does not", () => { server.checks = false; }],
  ])("is saved by a repeat when the server %s and the session is the same", async (_name, start) => {
    start();
    await getTasks();
    await waiting();
    await repeat();
    expect(server.savedAs).toEqual(["alex"]);
  });

  it.each<[string, boolean, () => Promise<unknown> | void]>([
    ["checks the user", true, () => {}],
    ["checks the user and said so again", true, () => getTasks()],
    ["is older", false, () => {}],
    ["is older and answered in between", false, () => getTasks()],
    ["was updated", false, () => { server.checks = true; }],
    ["was updated and answered in between", false, () => { server.checks = true; return getTasks(); }],
    ["was set back", true, () => { server.checks = false; }],
    ["was set back and answered in between", true, () => { server.checks = false; return getTasks(); }],
    ["was set back after it had said so again", true, async () => {
      await getTasks();
      server.checks = false;
      await getTasks();
    }],
  ])("is not saved under another account when the server %s", async (_name, checks, meanwhile) => {
    server.checks = checks;
    await getTasks();
    await waiting();
    server.session = "sam";
    await meanwhile();
    await repeat();
    expect(server.savedAs).toEqual([]);
    expect(store.getSnapshot().state.ops).toMatchObject([{ state: "unanswered" }]);
  });
});
