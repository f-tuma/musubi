import { beforeEach, expect, it, vi } from "vitest";
import { CalendarSchema, editedEvent, EventSchema } from "@musubi/types";
import { changesServer, lostBefore } from "@/test/changesServer";
import { disk, secure, wipePhone } from "@/test/phone";

const h = vi.hoisted(() => ({ confirm: vi.fn(), fetch: vi.fn(), refresh: vi.fn(async () => {}), toast: vi.fn() }));
vi.mock("react", async (original) => ({ ...await original<typeof import("react")>(), useState: (value: unknown) => [value, vi.fn()] }));
vi.mock("react-native", () => ({ Alert: {}, Platform: { OS: "android" } }));
vi.mock("@/lib/confirm", () => ({ confirm: h.confirm }));
vi.mock("zustand", async (original) => ({ ...await original<typeof import("zustand")>(), useStore: (store: { getState: () => unknown }) => store.getState() }));
vi.mock("@/contexts/ServerContext", () => ({ useServer: () => ({
  apiUrl: "https://home.test", authClient: { $fetch: h.fetch, useSession: () => ({ data: { user: { id: "me" } } }) },
}) }));
vi.mock("@/components/ui/Toast", () => ({ showToast: h.toast }));
vi.mock("expo-router", () => ({ router: {} }));
vi.mock("@/hooks/useRefreshData", () => ({ refreshEventData: h.refresh }));
vi.mock("@/lib/signOut", () => ({ notifySessionExpired: vi.fn() }));
vi.mock("@/services/federation", () => ({ setHomeRequester: vi.fn(), remoteForCalendar: () => null }));
vi.mock("@/services/notifications", () => ({ cancelEventNotification: vi.fn(async () => {}), setReminderWriter: vi.fn(), syncScheduledReminders: vi.fn(async () => {}) }));
vi.mock("@/services/eventsCache", () => ({ cacheDeleteEvents: vi.fn(async () => {}), cacheUpsertEvents: vi.fn(async () => {}) }));
vi.mock("@/services/tasksCache", () => ({ cacheDeleteTasks: vi.fn(), cacheGetTasks: () => null, cacheSetTasks: vi.fn() }));
vi.mock("@/store/useSettingsStore", () => ({ useSettingsStore: () => ({ dateFormat: "DMY", timeFormat: "24h" }) }));

const FILE = "changes.db";
const calendar = CalendarSchema.parse({ id: "00000000-0000-4000-8000-000000000001", color: "red", creatorID: "me", members: [], name: "Home", role: "owner" });
const saved = EventSchema.parse({
  calendars: [calendar.id], color: "#7A8BA3", creatorID: "me", description: null, end: "2026-09-01T10:00:00Z", id: "00000000-0000-4000-8000-000000000002",
  isAllDay: false, isCanceled: false, location: null, organizer: "me", originCalendarID: calendar.id, recurrence: null, revision: 1,
  start: "2026-09-01T09:00:00Z", title: "Lunch", url: null,
});
const server = changesServer("event");

/** What the person sees after a start of the app on this phone. */
async function start() {
  disk.closeAll();
  vi.resetModules();
  const { useApi } = await import("@/services/api");
  const { setChangeOwner } = await import("@/services/changes");
  const { eventChanges, updateEvent } = await import("@/services/eventChanges");
  const { useEventsStore } = await import("@/store/useEventsStore");
  const { useUnsavedChanges } = await import("./useUnsavedChanges");
  const api = useApi();
  setChangeOwner({ email: "me@example.test", id: "me@home", userId: "me" });
  useEventsStore.getState().loadEvents([saved]);
  h.refresh.mockImplementation(async () => { eventChanges.ready(api); });
  return {
    edit: (title: string) => updateEvent(editedEvent(saved, { ...saved, title }), api, { keep: true }).then(() => "saved", (error: Error) => error.message),
    unsaved: () => useUnsavedChanges(),
  };
}

let app: Awaited<ReturnType<typeof start>>;
beforeEach(async () => {
  wipePhone(); server.reset(); vi.clearAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  h.fetch.mockImplementation(server.fetch);
  server.rows.set(saved.id, JSON.parse(JSON.stringify(saved)));
  app = await start();
  server.next = [lostBefore, lostBefore];
  await app.edit("Dinner");
});

it("says after a restart that a change waits, and sends it when the person tries now", async () => {
  app = await start();
  expect(app.unsaved()).toMatchObject({ discard: undefined, entries: [], notice: "Waiting for the server. 1 change not saved yet." });
  await app.unsaved().tryNow();
  await vi.waitFor(() => expect(app.unsaved().notice).toBeUndefined());
  expect([server.rows.get(saved.id)!.title, h.toast.mock.calls]).toEqual(["Dinner", []]);
});

it.each([
  ["from a backup", () => secure.values().clear(), "1 change from a backup was not taken over. Discard it to make new ones.", "1 change of m•••@e•••.test"],
  ["of a newer app", () => disk.sql(FILE, "PRAGMA user_version = 9"), "A newer version of the app stored changes here. Update the app to send them.", "All unsent changes in the file"],
  ["that make no sense", () => disk.sql(FILE, "UPDATE change SET content = '{}'"), "The unsent changes on this phone are damaged and cannot be sent. Discard them to make new ones.", "All unsent changes in the file"],
])("says why changes %s are not in use, and deletes them only after a question", async (_, alter, notice, what) => {
  alter();
  app = await start();
  expect(app.unsaved().notice).toBe(notice);
  app.unsaved().discard!();
  const [{ message }, discard] = h.confirm.mock.calls[0];
  expect(message).toBe(`${what} will be deleted from this phone. What the server has stays as it is.`);
  expect([app.unsaved().notice, disk.sql(FILE, "SELECT * FROM change").length]).toEqual([notice, 1]);
  discard();
  expect(app.unsaved()).toMatchObject({ discard: undefined, notice: undefined });
  expect(await app.edit("Supper")).toBe("saved");
});

it("offers no discarding while the phone is locked, and says when trying did not help", async () => {
  secure.lock();
  app = await start();
  expect(app.unsaved()).toMatchObject({ discard: undefined, notice: "This phone cannot read its unsent changes now, so nothing new can be changed." });
  await app.unsaved().tryNow();
  expect(h.toast).toHaveBeenCalledWith({ message: "This phone still cannot store or read changes." });
  secure.lock(false);
  await app.unsaved().tryNow();
  await vi.waitFor(() => expect(app.unsaved().notice).toBeUndefined());
  expect(server.rows.get(saved.id)!.title).toBe("Dinner");
});

it("says that the file could not be deleted, and keeps it", async () => {
  secure.values().clear();
  app = await start();
  app.unsaved().discard!();
  const [, discard] = h.confirm.mock.calls[0];
  disk.lose(FILE);
  discard();
  expect(h.toast).toHaveBeenCalledWith({ message: "This phone could not discard the changes. Try again." });
});
