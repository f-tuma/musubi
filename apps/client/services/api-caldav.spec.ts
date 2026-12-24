import { createAuthClient } from "better-auth/client";
import { beforeEach, expect, it, vi } from "vitest";
import { userFacingError } from "@/lib/network";
import { useApi } from "./api";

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
const wrongCredentials = { error: "Could not connect to CalDAV server — check URL and credentials.", requestId: "r1" };
const connectedAccount = { id: "account-1", readCalendars: 0, unreadCalendars: [{ name: "Work", reason: "Musubi could not read it." }] };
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
});

it("keeps wrong credentials and answers without the account as errors, shown as before", async () => {
  const api = useApi();
  const connect = () => api.connectCaldav(...signIn);
  // Over HTTP/1.1 the status line has a reason phrase; HTTP/2 has none. The
  // error text of the body is not what the phone has shown so far.
  for (const [statusText, text] of [["Bad Request", "Bad Request"], ["", "Could not connect — check your credentials."]]) {
    h.answer = json(wrongCredentials, 400, statusText);
    expect(shown(await connect().catch((error: unknown) => error))).toBe(text);
    // An older server: the same failure without the account.
    h.answer = json({ ...partial, connectedAccount: undefined }, 400, statusText);
    expect(shown(await connect().catch((error: unknown) => error))).toBe(text);
  }
});
