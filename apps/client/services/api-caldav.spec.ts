import { createAuthClient } from "better-auth/client";
import { beforeEach, expect, it, vi } from "vitest";
import { userFacingError } from "@/lib/network";
import { CaldavUnreadError, useApi } from "./api";

// The real Better Auth client parses the answers, as on the phone.
const h = vi.hoisted(() => ({ answer: undefined as undefined | (() => Response) }));
vi.mock("@/contexts/ServerContext", () => ({
  useServer: () => ({
    apiUrl: "https://home.test",
    authClient: createAuthClient({
      baseURL: "https://home.test",
      fetchOptions: { customFetchImpl: async () => h.answer!() },
    }),
  }),
}));
vi.mock("expo-secure-store", () => ({}));
vi.mock("@/services/federation", () => ({ setHomeRequester: vi.fn() }));
vi.mock("@/services/notifications", () => ({ setReminderWriter: vi.fn() }));
vi.mock("@/lib/signOut", () => ({ notifySessionExpired: vi.fn() }));
vi.mock("@/lib/serverDiagnostics", () => ({ diagnosticFetchFor: vi.fn() }));

const json = (body: unknown, status: number, statusText = "") => () =>
  new Response(JSON.stringify(body), { status, statusText, headers: { "content-type": "application/json" } });
// Wrong credentials and an unreachable server both fail discovery with this sentence.
const wrongCredentials = { error: "Could not connect to CalDAV server — check URL and credentials. (iCloud requires an app-specific password.)", requestId: "r1" };
const connectedAccount = { id: "account-1", readCalendars: 0, unreadCalendars: [{ name: "Work", code: "failed", reason: "Musubi could not read it." }] };
const partial = { error: "Credentials were accepted, but the initial calendar sync failed.", connectedAccount, requestId: "r2" };
const signIn = ["https://caldav.icloud.com", "me@icloud.com", "app-password"] as const;
// What the sheet shows for a failure, with its own fallback.
const shown = (error: unknown) => userFacingError(error, "Could not connect — check your credentials.");

beforeEach(() => { vi.spyOn(console, "error").mockImplementation(() => {}); });

it("returns the connected account when some of its calendars were not read", async () => {
  const api = useApi();
  const connect = () => api.connectCaldav(...signIn);
  h.answer = json(partial, 400, "Bad Request");
  await expect(connect()).resolves.toEqual({ connectedAccount });
  h.answer = json(null, 200);
  await expect(connect()).resolves.toEqual({});
  // A success that names calendars Musubi may not read.
  const notAllowed = { ...connectedAccount, readCalendars: 1, unreadCalendars: [{ name: "Team", code: "not_allowed", reason: "Musubi is not allowed to read it." }] };
  h.answer = json({ connectedAccount: notAllowed }, 200, "OK");
  await expect(connect()).resolves.toEqual({ notAllowed });
  h.answer = () => new Response("OK", { status: 200, headers: { "content-type": "text/plain" } });
  await expect(connect()).resolves.toEqual({});
});

it("shows the server's sentence for a plain 400 over HTTP/1.1 and HTTP/2", async () => {
  const api = useApi();
  const connect = () => api.connectCaldav(...signIn);
  const missing = { error: "serverUrl, username and password are required...", requestId: "r3" };
  // Over HTTP/1.1 the status line has a reason phrase; HTTP/2 has none.
  for (const statusText of ["Bad Request", ""]) {
    h.answer = json(wrongCredentials, 400, statusText);
    expect(shown(await connect().catch((error: unknown) => error))).toBe(wrongCredentials.error);
    h.answer = json(missing, 400, statusText);
    expect(shown(await connect().catch((error: unknown) => error))).toBe(missing.error);
    // An older server: the same failure without the account.
    h.answer = json({ ...partial, connectedAccount: undefined }, 400, statusText);
    expect(shown(await connect().catch((error: unknown) => error))).toBe(partial.error);
  }
});

it("shows the words of the server for other statuses, and says when a 400 has none", async () => {
  const api = useApi();
  const connect = () => api.connectCaldav(...signIn);
  for (const [body, statusText, text] of [
    [{ requestId: "r4" }, "Bad Request", "The server did not say why."],
    [{ error: " ", requestId: "r5" }, "", "Could not connect — check your credentials."],
  ] as const) {
    h.answer = json(body, 400, statusText);
    expect(shown(await connect().catch((error: unknown) => error))).toBe(text);
  }
  h.answer = json({ error: "Internal server error", requestId: "r6" }, 500, "Internal Server Error");
  expect(shown(await connect().catch((error: unknown) => error))).toBe(
    shown(new Error("500: Internal server error")),
  );
});

it("Try again shows the server's sentence when the account cannot be read", async () => {
  const api = useApi();
  const tryAgain = () => api.syncProviderCalendars({ provider: "caldav", accountId: "account-1" });
  const forbidden = { error: "Musubi can no longer read the calendar “Work”. Your other calendars are connected. Check the sharing settings at your calendar provider.", requestId: "r7" };
  const wait = { error: "Musubi cannot read the calendars right now. Try again in 10 minutes.", requestId: "r8" };
  for (const statusText of ["Bad Request", ""]) for (const body of [forbidden, wait]) {
    h.answer = json(body, 400, statusText);
    expect(userFacingError(await tryAgain().catch((error: unknown) => error))).toBe(body.error);
  }
  h.answer = json(null, 200);
  await expect(tryAgain()).resolves.toBeUndefined();
  // A newer server names each calendar still not read.
  const left = { id: "account-1", readCalendars: 1, unreadCalendars: [{ name: "Work", code: "not_allowed", reason: "Musubi is not allowed to read it." }] };
  h.answer = json({ ...forbidden, connectedAccount: left }, 400, "Bad Request");
  const named = await tryAgain().catch((error: unknown) => error);
  expect(named).toBeInstanceOf(CaldavUnreadError);
  expect((named as CaldavUnreadError).connectedAccount).toEqual(left);
  expect(userFacingError(named)).toBe(forbidden.error);
  // A refresh of every account keeps the plain error.
  const all = await api.syncProviderCalendars({}).catch((error: unknown) => error);
  expect(all).not.toBeInstanceOf(CaldavUnreadError);
});
