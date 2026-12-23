import { beforeEach, describe, expect, it, vi } from "vitest";
import { authClient, notifyAuthExpired } from "./auth-client";
import { checkSessionOwner, isSessionOwner } from "./session-owner";

vi.mock("./auth-client", () => ({ authClient: { getSession: vi.fn() }, notifyAuthExpired: vi.fn() }));

const session = (answer: unknown) => vi.mocked(authClient.getSession).mockResolvedValue(answer as never);
const owned = (id: string) => session({ data: { user: { id } }, error: null });

beforeEach(() => {
  vi.clearAllMocks();
  window.dispatchEvent(new Event("blur"));
});

describe("whose session it is", () => {
  it("is known after the server said so", async () => {
    owned("alex");
    expect(isSessionOwner("alex")).toBe(false);
    expect(await checkSessionOwner("alex")).toBe(true);
    expect(isSessionOwner("alex")).toBe(true);
    expect(isSessionOwner("sam")).toBe(false);
    expect(notifyAuthExpired).not.toHaveBeenCalled();
  });

  it.each([
    ["the tab loses the focus", () => window.dispatchEvent(new Event("blur"))],
    ["the network is back", () => window.dispatchEvent(new Event("online"))],
    ["the tab is hidden or shown", () => document.dispatchEvent(new Event("visibilitychange"))],
  ])("is open again after %s", async (_name, happen) => {
    owned("alex");
    await checkSessionOwner("alex");
    happen();
    expect(isSessionOwner("alex")).toBe(false);
  });

  it("does not trust an answer from before the tab lost the focus", async () => {
    owned("alex");
    const answer = checkSessionOwner("alex");
    window.dispatchEvent(new Event("blur"));
    expect(await answer).toBe(false);
    expect(isSessionOwner("alex")).toBe(false);
  });

  it.each([
    ["somebody else's", { data: { user: { id: "sam" } }, error: null }],
    ["over", { data: null, error: null }],
    ["refused", { data: null, error: { status: 401 } }],
  ])("sends nothing and has the session read again when it is %s", async (_name, answer) => {
    session(answer);
    expect(await checkSessionOwner("alex")).toBe(false);
    expect(notifyAuthExpired).toHaveBeenCalledOnce();
  });

  it("sends nothing and ends nothing when the server did not say", async () => {
    session({ data: null, error: { status: 503 } });
    expect(await checkSessionOwner("alex")).toBe(false);
    vi.mocked(authClient.getSession).mockRejectedValue(new TypeError("Failed to fetch"));
    expect(await checkSessionOwner("alex")).toBe(false);
    expect(notifyAuthExpired).not.toHaveBeenCalled();
  });
});
