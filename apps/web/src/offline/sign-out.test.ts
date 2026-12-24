import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const order: string[] = [];

vi.mock("~/api/realtime", () => ({
  closeRealtimeStream: () => order.push("close-stream"),
}));
vi.mock("~/auth/auth-client", () => ({
  authClient: {
    signOut: () => {
      order.push("sign-out");
      return Promise.resolve();
    },
  },
}));
const push = vi.hoisted(() => ({ tellServer: vi.fn() }));
vi.mock("~/api/resources", () => ({ subscribePush: vi.fn(), unsubscribePush: push.tellServer }));
vi.mock("./persister", () => ({
  clearAllSnapshots: () => {
    order.push("clear-snapshot");
    return Promise.resolve();
  },
}));
vi.mock("~/calendar/change-stores", () => ({
  stopChangeStores: () => order.push("stop-changes"),
}));
vi.mock("./session-marker", () => ({
  clearSessionMarker: () => order.push("clear-marker"),
}));

const { signOutAndReset } = await import("./sign-out");

describe("signOutAndReset", () => {
  beforeEach(() => {
    order.length = 0;
  });

  it("leaves nothing local behind before it releases the session", async () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(["calendars"], [{ id: "cal-1" }]);
    const onDone = vi.fn(() => order.push("navigate"));

    await signOutAndReset({ chosen: true, onDone, queryClient });

    // The stream goes first — still open, it answers the next server nudge by
    // refetching into the cache we are about to empty. Navigation is last, so
    // the login screen cannot paint over data that is still in memory.
    expect(order).toEqual([
      "close-stream",
      "stop-changes",
      "clear-snapshot",
      "clear-marker",
      "sign-out",
      "navigate",
    ]);
    expect(queryClient.getQueryData(["calendars"])).toBeUndefined();
  });

  it("still wipes the machine when the server cannot be told", async () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(["events"], [{ id: "event-1" }]);
    const { authClient } = await import("~/auth/auth-client");
    vi.spyOn(authClient, "signOut").mockRejectedValueOnce(
      new TypeError("Failed to fetch"),
    );

    // Signing out offline must not throw and must not leave the calendar in
    // memory: the cookie dies on the server's next look, the data dies now.
    await expect(signOutAndReset({ chosen: true, queryClient })).resolves.toBeUndefined();
    expect(queryClient.getQueryData(["events"])).toBeUndefined();
    expect(order).toContain("clear-snapshot");
  });

  describe("in a browser with reminders", () => {
    const giveUp = vi.fn(() => Promise.resolve(order.push("give-up-subscription") > 0));
    beforeEach(() => {
      giveUp.mockClear();
      push.tellServer.mockReset().mockImplementation(async () => void order.push("end-reminders"));
      const subscription = { endpoint: "https://push.example.test/1", unsubscribe: giveUp };
      vi.stubGlobal("PushManager", class {});
      vi.stubGlobal("Notification", class {});
      vi.stubGlobal("navigator", {
        serviceWorker: { getRegistration: async () => ({ pushManager: { getSubscription: async () => subscription } }) },
      });
    });
    afterEach(() => vi.unstubAllGlobals());
    const signOut = (chosen: boolean) => signOutAndReset({ chosen, queryClient: new QueryClient() });

    it("ends them while the server still knows the session", async () => {
      await signOut(true);
      expect(push.tellServer).toHaveBeenCalledExactlyOnceWith({ endpoint: "https://push.example.test/1" });
      expect(order.slice(-2)).toEqual(["end-reminders", "sign-out"]);
      expect(giveUp).not.toHaveBeenCalled();
    });

    it("gives the subscription up when the server cannot be told", async () => {
      push.tellServer.mockRejectedValueOnce(new TypeError("Failed to fetch"));
      await signOut(true);
      expect(order.slice(-2)).toEqual(["give-up-subscription", "sign-out"]);
    });

    it("keeps them when the session merely ran out", async () => {
      await signOut(false);
      expect(push.tellServer).not.toHaveBeenCalled();
      expect(giveUp).not.toHaveBeenCalled();
    });
  });
});
