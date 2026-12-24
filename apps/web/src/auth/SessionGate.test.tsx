import { act, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AUTH_EXPIRED_EVENT } from "./auth-client";
import { SessionGate } from "./SessionGate";
import { onSessionConfirmed } from "./session-signal";

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  invalidate: vi.fn(),
  navigate: vi.fn(),
  queryClient: {},
  refetch: vi.fn(),
  session: { user: { id: "signed-in-user" } } as object | null,
  sessionState: {} as { error?: object | null; isRefetching?: boolean },
  signOutAndReset: vi.fn(),
  stopChangeStores: vi.fn(),
}));

vi.mock("./auth-client", () => ({
  AUTH_EXPIRED_EVENT: "musubi:auth-expired",
  authClient: {
    getSession: mocks.getSession,
    useSession: () => ({
      data: mocks.session,
      isPending: false,
      refetch: mocks.refetch,
      ...mocks.sessionState,
    }),
  },
}));
vi.mock("./use-session-user", () => ({
  useSessionUser: () => ({ fromSnapshot: false }),
}));
vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => mocks.queryClient,
}));
vi.mock("@tanstack/react-router", () => ({
  Outlet: () => <div>Calendar workspace</div>,
  useLocation: () => ({ pathname: "/app", searchStr: "" }),
  useNavigate: () => mocks.navigate,
  useRouter: () => ({ invalidate: mocks.invalidate }),
}));
vi.mock("~/calendar/components/AnnouncementDialog", () => ({
  AnnouncementGate: () => null,
}));
vi.mock("~/calendar/change-stores", () => ({ stopChangeStores: mocks.stopChangeStores }));
vi.mock("~/components/route-state", () => ({ RouteState: ({ title }: { title: string }) => <p>{title}</p> }));
vi.mock("~/offline/sign-out", () => ({
  signOutAndReset: mocks.signOutAndReset,
}));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.session = { user: { id: "signed-in-user" } };
  mocks.stopChangeStores.mockReturnValue(0);
  mocks.sessionState = {};
});

async function checkSession() {
  render(<SessionGate />);
  act(() => window.dispatchEvent(new Event(AUTH_EXPIRED_EVENT)));
  // Wait for the entire check, including its sign-out/refetch decision.
  await waitFor(() => expect(mocks.invalidate).toHaveBeenCalledTimes(1));
  expect(mocks.getSession).toHaveBeenCalledTimes(1);
}

describe("SessionGate auth-expired confirmation", () => {
  it.each([0, 429, 500, 503])(
    "keeps local session state when the check resolves with HTTP error %s",
    async (status) => {
      mocks.getSession.mockResolvedValue({ data: null, error: { status } });
      await checkSession();
      expect(mocks.signOutAndReset).not.toHaveBeenCalled();
      expect(mocks.refetch).not.toHaveBeenCalled();
      expect(mocks.navigate).not.toHaveBeenCalled();
      expect(screen.getByText("Calendar workspace")).toBeTruthy();
    },
  );

  it("keeps local session state when the check rejects", async () => {
    mocks.getSession.mockRejectedValue(new TypeError("Failed to fetch"));
    await checkSession();
    expect(mocks.signOutAndReset).not.toHaveBeenCalled();
    expect(mocks.refetch).not.toHaveBeenCalled();
  });

  it.each([null, { status: 401 }])(
    "clears local state for a confirmed missing session (error: %j)",
    async (error) => {
      mocks.getSession.mockResolvedValue({ data: null, error });
      await checkSession();
      expect(mocks.signOutAndReset).toHaveBeenCalledExactlyOnceWith({
        chosen: false,
        queryClient: mocks.queryClient,
      });
      expect(mocks.refetch).not.toHaveBeenCalled();
    },
  );

  it("refreshes a session that is still valid", async () => {
    mocks.getSession.mockResolvedValue({
      data: { user: { id: "signed-in-user" } },
      error: null,
    });
    await checkSession();
    expect(mocks.refetch).toHaveBeenCalledTimes(1);
    expect(mocks.signOutAndReset).not.toHaveBeenCalled();
  });

  it("says who is signed in each time a read of the session ends well", async () => {
    const heard = vi.fn();
    const stop = onSessionConfirmed(heard);
    const view = render(<SessionGate />);
    expect(heard).toHaveBeenLastCalledWith("signed-in-user", expect.any(Boolean));
    heard.mockClear();
    for (const [state, times] of [[{ isRefetching: true }, 0], [{ error: { status: 503 } }, 0], [{ isRefetching: true }, 0], [{ error: null }, 1]] as const) {
      mocks.sessionState = state;
      view.rerender(<SessionGate />);
      expect(heard).toHaveBeenCalledTimes(times);
    }
    expect(heard).toHaveBeenCalledWith("signed-in-user", true);
    stop();
  });

  it.each([[2, 2], [0, undefined]])("tells the login page that %i changes were left", async (left, unsaved) => {
    mocks.getSession.mockResolvedValue({ data: null, error: { status: 401 } });
    mocks.stopChangeStores.mockReturnValueOnce(left);
    mocks.signOutAndReset.mockImplementationOnce(async () => {
      expect(mocks.stopChangeStores).toHaveBeenCalledTimes(1);
      mocks.session = null;
    });
    const view = render(<SessionGate />);
    act(() => window.dispatchEvent(new Event(AUTH_EXPIRED_EVENT)));
    await waitFor(() => expect(mocks.invalidate).toHaveBeenCalledTimes(1));
    view.rerender(<SessionGate />);
    expect(mocks.navigate).toHaveBeenCalledExactlyOnceWith({ replace: true, search: { redirect: "/app", unsaved }, to: "/login" });
  });
});
