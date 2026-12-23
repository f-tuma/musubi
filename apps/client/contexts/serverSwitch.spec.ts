import { beforeEach, expect, it, vi } from "vitest";
import type { Fields } from "@musubi/optimistic";

type Option = { label: string; onPress: () => void };
type Server = { apiUrl: string; setNewServerUrl: (url: string) => Promise<void> };
const h = vi.hoisted(() => ({
  dialogs: [] as { cancel: () => void; message: string; options: Option[] }[],
  effects: [] as (() => void)[], state: undefined as unknown, stored: new Map<string, string>(),
}));
vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useEffect: (effect: () => void) => { h.effects.push(effect); },
  useState: () => [h.state, (next: unknown) => { h.state = next; }],
}));
vi.mock("@react-native-google-signin/google-signin", () => ({ GoogleSignin: {} }));
vi.mock("expo-router", () => ({ router: {} }));
vi.mock("expo-secure-store", async () => ({
  ...(await import("@/test/phone")).secureStorePlatform(),
  getItemAsync: async (key: string) => h.stored.get(key) ?? null,
  setItemAsync: async (key: string, value: string) => { h.stored.set(key, value); },
}));
vi.mock("@/components/ui/Toast", () => ({ showToast: vi.fn() }));
vi.mock("@/lib/authStorageUpgrade", () => ({ prepareAuthStorage: async () => {} }));
vi.mock("@/lib/confirm", () => ({ chooseOption: (_title: string, message: string, options: Option[], _quiet: boolean, cancel: () => void) => { h.dialogs.push({ cancel, message, options }); } }));
vi.mock("@/lib/onboardingState", () => ({ resetOnboardingRoute: vi.fn() }));
vi.mock("@/lib/serverDiagnostics", () => ({ recordServerDiagnostic: vi.fn() }));
vi.mock("@/services/agendaWidget", () => ({ clearAgendaWidget: async () => {} }));
vi.mock("@/services/auth-client", () => ({ createClient: (url: string) => ({ url }) }));
vi.mock("@/services/eventsCache", () => ({ cacheClearAll: async () => {} }));
vi.mock("@/services/federation", () => ({ resetFederatedAccounts: async () => {} }));
vi.mock("@/services/notifications", () => ({ clearAllEventNotifications: async () => {} }));
vi.mock("@/services/settingsSync", () => ({ resetSettingsSync: vi.fn() }));
vi.mock("@/store/useCalendarsStore", () => ({ useCalendarsStore: { getState: () => ({ loadCalendars: vi.fn() }) } }));
vi.mock("@/store/useEventDetailStore", () => ({ resetEventModalSnapshots: vi.fn() }));
vi.mock("@/store/useEventsStore", () => ({ useEventsStore: { getState: () => ({ resetEvents: vi.fn() }) } }));

const { createChanges, endChanges, setChangeOwner, unsavedChanges } = await import("@/services/changes");
const { ServerProvider } = await import("./ServerContext");

const note = { id: "note", revision: 1, title: "Call the plumber" };
const changes = createChanges<typeof note, null>({
  attempt: () => ({ read: async () => undefined, save: async () => { throw new TypeError("Network request failed"); } }),
  document: ({ title }, rev) => ({ fields: { title }, rev }),
  duplicate: "duplicate", find: async () => note, name: "task", parse: () => note, saved: () => note, tell: vi.fn(),
  withFields: (item, fields: Fields) => ({ ...item, ...fields }),
});
const provided = () => (ServerProvider({ children: null }) as { props: { value: Server } }).props.value;

beforeEach(async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  Object.assign(h, { dialogs: [], effects: [], state: null });
  h.stored.clear();
  h.stored.set("API_URL", "https://home.test");
  setChangeOwner({ email: "me@example.test", id: "me@home", userId: "me" });
  endChanges();
  ServerProvider({ children: null });
  h.effects[0]();
  await vi.waitFor(() => expect(h.state).toBeTruthy());
  await changes.edit(note, { title: "Call the doctor" }, null, { keep: true }).catch(() => {});
  setChangeOwner(null);
});

it("asks before it switches, and staying keeps the server and the change", async () => {
  const switching = provided().setNewServerUrl("https://other.test");
  await vi.waitFor(() => expect(h.dialogs).toHaveLength(1));
  expect(h.dialogs[0].message).not.toContain("Call");
  h.dialogs[0].cancel();
  await switching;
  expect([provided().apiUrl, h.stored.get("API_URL"), unsavedChanges().count]).toEqual(["https://home.test", "https://home.test", 1]);
});

it("switches and ends the change when the person says so", async () => {
  const switching = provided().setNewServerUrl("https://other.test");
  await vi.waitFor(() => expect(h.dialogs).toHaveLength(1));
  h.dialogs[0].options.find(({ label }) => label === "Switch and discard")!.onPress();
  await switching;
  expect([provided().apiUrl, h.stored.get("API_URL"), unsavedChanges().count]).toEqual(["https://other.test", "https://other.test", 0]);
});

it("does not ask when the address is the one in use", async () => {
  await provided().setNewServerUrl("HTTPS://HOME.TEST/");
  expect([h.dialogs, unsavedChanges().count]).toEqual([[], 1]);
});
