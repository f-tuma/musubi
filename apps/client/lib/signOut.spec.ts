import { beforeEach, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  confirm: vi.fn<(options: { message?: string }, onConfirm: () => void) => void>(), end: vi.fn(() => 0), replace: vi.fn(), toast: vi.fn(), unsaved: vi.fn(() => 0),
}));
vi.mock("@react-native-google-signin/google-signin", () => ({ GoogleSignin: { signOut: vi.fn(async () => {}) } }));
vi.mock("expo-router", () => ({ router: { replace: h.replace } }));
vi.mock("@/components/ui/Toast", () => ({ showToast: h.toast }));
vi.mock("@/lib/confirm", () => ({ confirm: h.confirm }));
vi.mock("@/lib/onboardingState", () => ({ resetOnboardingRoute: vi.fn() }));
vi.mock("@/services/agendaWidget", () => ({ clearAgendaWidget: vi.fn(async () => {}) }));
vi.mock("@/services/changes", () => ({
  changeCount: (count: number) => (count === 1 ? "1 change" : `${count} changes`), endChanges: h.end, unsavedCount: h.unsaved,
}));
vi.mock("@/services/eventsCache", () => ({ cacheClearAll: vi.fn(async () => {}) }));
vi.mock("@/services/federation", () => ({ resetFederatedAccounts: vi.fn(async () => {}) }));
vi.mock("@/services/notifications", () => ({ clearAllEventNotifications: vi.fn(async () => {}) }));
vi.mock("@/services/settingsSync", () => ({ resetSettingsSync: vi.fn() }));
vi.mock("@/store/useCalendarsStore", () => ({ useCalendarsStore: { getState: () => ({ loadCalendars: vi.fn() }) } }));
vi.mock("@/store/useEventDetailStore", () => ({ resetEventModalSnapshots: vi.fn() }));
vi.mock("@/store/useEventsStore", () => ({ useEventsStore: { getState: () => ({ resetEvents: vi.fn() }) } }));

const { requestSignOut, signOutAndReset } = await import("./signOut");
const signOut = vi.fn(async () => {});

/** The changes that are there until they are ended. */
function holdChanges(count: number) {
  let held = count;
  h.unsaved.mockImplementation(() => held);
  h.end.mockImplementation(() => { const ended = held; held = 0; return ended; });
}

beforeEach(() => { vi.clearAllMocks(); holdChanges(0); });

it("signs out at once when everything is saved", async () => {
  await requestSignOut({ signOut });
  expect([h.confirm.mock.calls.length, signOut.mock.calls.length, h.replace.mock.calls]).toEqual([0, 1, [["/(auth)/welcome"]]]);
});

it("asks before it ends unsaved changes, and ends nothing until then", async () => {
  holdChanges(2);
  await requestSignOut({ signOut });
  expect(h.confirm.mock.calls[0][0].message).toBe("2 changes are not saved yet. Signing out discards them.");
  expect([h.end.mock.calls.length, signOut.mock.calls.length]).toEqual([0, 0]);

  h.confirm.mock.calls[0][1]();
  await vi.waitFor(() => expect(h.replace).toHaveBeenCalledWith("/(auth)/welcome"));
  expect([signOut.mock.calls.length, h.toast.mock.calls]).toEqual([1, []]);
});

it("says what may be lost when the session ends by itself", async () => {
  holdChanges(1);
  await signOutAndReset({ signOut });
  expect(h.confirm).not.toHaveBeenCalled();
  expect(h.toast).toHaveBeenCalledWith({ message: "1 change may not have been saved." });
});
