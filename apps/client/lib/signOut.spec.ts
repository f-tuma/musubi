import { beforeEach, expect, it, vi } from "vitest";
import { CalendarSchema, editedEvent, EventSchema, type Event } from "@musubi/types";
import { changesServer, lostBefore, refuse } from "@/test/changesServer";
import { disk } from "@/test/phone";

type Option = { label: string; onPress: () => void };
type Dialog = { cancel: () => void; message: string; options: Option[]; title: string };
const h = vi.hoisted(() => ({ dialogs: [] as Dialog[], fetch: vi.fn(), replace: vi.fn(), toast: vi.fn() }));
vi.mock("@react-native-google-signin/google-signin", () => ({ GoogleSignin: { signOut: vi.fn(async () => {}) } }));
vi.mock("expo-router", () => ({ router: { canDismiss: () => false, replace: h.replace } }));
vi.mock("@/components/ui/Toast", () => ({ showToast: h.toast }));
vi.mock("@/contexts/ServerContext", () => ({ useServer: () => ({ apiUrl: "https://home.test", authClient: { $fetch: h.fetch } }) }));
vi.mock("@/hooks/useRefreshData", () => ({ refreshEventData: vi.fn(async () => {}) }));
vi.mock("@/lib/confirm", () => ({ chooseOption: (title: string, message: string, options: Option[], _quiet: boolean, cancel: () => void) => { h.dialogs.push({ cancel, message, options, title }); } }));
vi.mock("@/lib/onboardingState", () => ({ resetOnboardingRoute: vi.fn() }));
vi.mock("@/services/agendaWidget", () => ({ clearAgendaWidget: vi.fn(async () => {}) }));
vi.mock("@/services/eventsCache", () => ({ cacheClearAll: vi.fn(async () => {}), cacheDeleteEvents: vi.fn(async () => {}), cacheUpsertEvents: vi.fn(async () => {}) }));
vi.mock("@/services/federation", () => ({ remoteForCalendar: () => null, resetFederatedAccounts: vi.fn(async () => {}), setHomeRequester: vi.fn() }));
vi.mock("@/services/notifications", () => ({
  cancelEventNotification: vi.fn(async () => {}), clearAllEventNotifications: vi.fn(async () => {}), setReminderWriter: vi.fn(), syncScheduledReminders: vi.fn(async () => {}),
}));
vi.mock("@/services/settingsSync", () => ({ resetSettingsSync: vi.fn() }));
vi.mock("@/store/useEventDetailStore", () => ({ resetEventModalSnapshots: vi.fn() }));

const { useApi } = await import("@/services/api");
const { endChanges, keptChanges, resumeChanges, setChangeOwner, unsavedChanges } = await import("@/services/changes");
const { addEvent, eventChanges, removeEvent, shownEvents, updateEvent } = await import("@/services/eventChanges");
const { useCalendarsStore } = await import("@/store/useCalendarsStore");
const { useEventsStore } = await import("@/store/useEventsStore");
const { confirmLeaving, recoverExpiredSession, requestSignOut } = await import("./signOut");

const calendar = CalendarSchema.parse({ id: "00000000-0000-4000-8000-000000000001", color: "red", creatorID: "me", members: [], name: "Home", role: "owner" });
const event = (last: number, title: string) => EventSchema.parse({
  calendars: [calendar.id], color: "#7A8BA3", creatorID: "me", description: null, end: "2026-09-01T10:00:00Z", id: `00000000-0000-4000-8000-0000000001${last}`,
  isAllDay: false, isCanceled: false, location: null, organizer: "me", originCalendarID: calendar.id, recurrence: null, revision: 1,
  start: "2026-09-01T09:00:00Z", title, url: null,
});
const [lunch, report] = [event(10, "Lunch"), event(11, "Report")];
const me = { email: "me@example.test", id: "me@home", userId: "me" };
const server = changesServer("event");
const api = useApi();
let cookie = "";
type SignOut = (options: { fetchOptions: { onRequest: () => Promise<void> } }) => Promise<{ error: unknown }>;
/** Like the real one: the phone forgets its session, then the request goes out, then its answer comes. */
const signOutWith = (answer: () => Promise<{ error: unknown }>): SignOut => async ({ fetchOptions }) => {
  cookie = "";
  await fetchOptions.onRequest();
  return answer();
};
const signOut = vi.fn<SignOut>(signOutWith(async () => ({ error: null })));
/** The secure store fails, so the session stays. */
const stuck: SignOut = async () => { throw new Error("The secure store is not there"); };
const authClient = { getCookie: async () => cookie, signOut };
const rename = (seen: Event, title: string) => updateEvent(editedEvent(seen, { ...seen, title }), api, { keep: true }).catch(() => {});
const turn = () => new Promise((resolve) => setTimeout(resolve));
const dialog = async (count: number) => { await vi.waitFor(() => expect(h.dialogs).toHaveLength(count)); return h.dialogs[count - 1]; };
const labels = ({ options }: Dialog) => options.map(({ label }) => label);
const press = ({ options }: Dialog, label: string) => options.find((option) => option.label === label)!.onPress();
function load(events: Event[]) {
  useCalendarsStore.setState({ calendars: [calendar] });
  useEventsStore.getState().loadEvents(events);
}
/** A change that got no answer. */
async function waitingChange() {
  server.next = [lostBefore, lostBefore];
  await rename(lunch, "Dinner");
  server.seen = [];
}

beforeEach(() => {
  setChangeOwner(me); endChanges(); server.reset(); h.dialogs = []; cookie = "session"; vi.clearAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  h.fetch.mockImplementation(server.fetch);
  for (const row of [lunch, report]) server.rows.set(row.id, JSON.parse(JSON.stringify(row)));
  load([lunch, report]);
});

it("signs out at once when everything is saved", async () => {
  await requestSignOut(authClient);
  expect([h.dialogs, signOut.mock.calls.length, h.replace.mock.calls]).toEqual([[], 1, [["/(auth)/welcome"]]]);
});

it("asks with the count and the titles, and changes nothing when the person stays", async () => {
  server.next = [refuse(422, { message: "Too long." })];
  await rename(report, "Long report");
  await waitingChange();
  const asked = requestSignOut(authClient);
  const { cancel, message, title } = await dialog(1);
  expect([title, message, labels(h.dialogs[0])]).toEqual(["Sign out?", "2 changes are not confirmed yet: “Long report”, “Dinner”. The server may already have 1 of them.", ["Send now", "Sign out and discard"]]);
  cancel();
  await asked;
  expect([signOut.mock.calls.length, unsavedChanges().count]).toEqual([0, 2]);
});

it("ends the changes when the person leaves, and never sends them", async () => {
  await waitingChange();
  const asked = requestSignOut(authClient);
  expect((await dialog(1)).message).toBe("1 change is not confirmed yet: “Dinner”. The server may already have it.");
  press(h.dialogs[0], "Sign out and discard");
  await asked;
  expect(signOut).toHaveBeenCalledOnce();
  setChangeOwner(null); setChangeOwner(me); resumeChanges();
  await turn();
  expect([server.seen, unsavedChanges().count]).toEqual([[], 0]);
});

it("sends first and then signs out", async () => {
  await waitingChange();
  const asked = requestSignOut(authClient);
  press(await dialog(1), "Send now");
  await asked;
  expect([server.rows.get(lunch.id)!.title, server.writes, signOut.mock.calls.length, h.dialogs.length]).toEqual(["Dinner", 1, 1, 1]);
});

it("asks again when sending did not help, and offers no sending of what was refused", async () => {
  await waitingChange();
  const asked = requestSignOut(authClient);
  server.next = [refuse(422, { message: "Too long." })];
  press(await dialog(1), "Send now");
  expect(labels(await dialog(2))).toEqual(["Sign out and discard"]);
  expect(await confirmLeaving("Sign out?", "Sign out and discard")).toBe(false); // One question at a time.
  h.dialogs[1].cancel();
  await asked;
  expect([signOut.mock.calls.length, unsavedChanges().count]).toEqual([0, 1]);
});

it("keeps the changes of an expired session for the same person, unsent until they sign in again", async () => {
  await waitingChange();
  await recoverExpiredSession(authClient);
  expect([h.dialogs, h.toast.mock.calls]).toEqual([[], []]);
  resumeChanges();
  await turn();
  expect([server.seen, unsavedChanges()]).toEqual([[], { asked: 1, count: 1, email: "me@example.test", sendable: false, titles: [] }]);

  setChangeOwner(me);
  load([lunch, report]);
  expect(shownEvents().map(({ title }) => title)).toContain("Dinner");
  resumeChanges();
  await vi.waitFor(() => expect(server.rows.get(lunch.id)!.title).toBe("Dinner"));
  await vi.waitFor(() => expect(unsavedChanges().count).toBe(0));
  expect([server.writes, eventChanges.failed(eventChanges.store.getState().state)]).toEqual([1, []]);
});

it("asks again with the same key when the session expired before the answer came", async () => {
  const gate = Promise.withResolvers<void>();
  server.next = [async (run) => { const reply = run(); await gate.promise; return reply; }];
  const renamed = rename(lunch, "Dinner");
  await vi.waitFor(() => expect(server.seen).toHaveLength(1));
  await recoverExpiredSession(authClient);
  gate.resolve();
  await renamed;
  expect([useEventsStore.getState().events, unsavedChanges().count]).toEqual([[], 1]);
  setChangeOwner(me);
  load([lunch, report]);
  resumeChanges();
  await vi.waitFor(() => expect(unsavedChanges().count).toBe(0));
  expect([server.writes, new Set(server.seen.map(({ key }) => key)).size, shownEvents().map(({ title }) => title).sort()]).toEqual([1, 1, ["Dinner", "Report"]]);
});

it("does not count a deletion as done when its answer came after the session expired", async () => {
  const gate = Promise.withResolvers<void>();
  server.next = [async (run) => { const reply = run(); await gate.promise; return reply; }];
  await removeEvent(lunch, api);
  await vi.waitFor(() => expect(server.seen).toHaveLength(1));
  await recoverExpiredSession(authClient);
  gate.resolve();
  await turn();
  expect(unsavedChanges().count).toBe(1);
  setChangeOwner(me);
  load([lunch, report]); // A read from before the deletion.
  resumeChanges();
  await vi.waitFor(() => expect(unsavedChanges().count).toBe(0));
  expect([server.writes, new Set(server.seen.map(({ key }) => key)).size, shownEvents().map(({ title }) => title)]).toEqual([1, 1, ["Report"]]);
});

it("says that a refused change is not saved, for the server has decided", async () => {
  server.next = [refuse(422)];
  await rename(report, "Long report");
  const asked = requestSignOut(authClient);
  expect((await dialog(1)).message).toBe("1 change is not saved yet: “Long report”.");
  h.dialogs[0].cancel();
  await asked;
});

it("neither signs out nor asks again when the session expires while it sends", async () => {
  await waitingChange();
  const gate = Promise.withResolvers<void>();
  server.next = [async (run) => { await gate.promise; return run(); }];
  const asked = requestSignOut(authClient);
  press(await dialog(1), "Send now");
  await vi.waitFor(() => expect(server.seen).toHaveLength(1));
  setChangeOwner(null);
  gate.resolve();
  await asked;
  expect([h.dialogs.length, signOut.mock.calls.length, unsavedChanges().count]).toEqual([1, 0, 1]);
});

it("keeps the changes for their server when the same person id signs in on another one", async () => {
  await waitingChange();
  await recoverExpiredSession(authClient);
  setChangeOwner({ ...me, id: "me@other" });
  resumeChanges();
  await turn();
  expect([server.seen, unsavedChanges().count, keptChanges()]).toEqual([[], 0, [{ count: 1, email: me.email, owner: me.id }]]);
});

it("keeps the changes of an expired session, unseen and unsent, when somebody else signs in", async () => {
  await waitingChange();
  await recoverExpiredSession(authClient);
  setChangeOwner({ email: "other@example.test", id: "other@home", userId: "other" });
  load([lunch, report]);
  resumeChanges();
  await turn();
  expect([server.seen, unsavedChanges().count, shownEvents().map(({ title }) => title)]).toEqual([[], 0, ["Lunch", "Report"]]);
  // Leaving ends one's own changes only.
  await requestSignOut(authClient);
  expect(h.dialogs).toEqual([]);
  setChangeOwner(me);
  load([lunch, report]);
  resumeChanges();
  await turn();
  expect(server.seen).toEqual([]); // Not before a refresh has said what the server has now.
  eventChanges.ready(api);
  await vi.waitFor(() => expect(server.rows.get(lunch.id)!.title).toBe("Dinner"));
  expect(server.seen.map(({ user }) => user)).toEqual(["me"]);
});

it("asks before a server switch ends the changes of an expired session, and cannot send them", async () => {
  await waitingChange();
  await recoverExpiredSession(authClient);
  const asked = confirmLeaving("Switch server?", "Switch and discard");
  // Nobody is signed in: whoever holds the phone does not learn what they are.
  expect((await dialog(1)).message).toBe("1 change is not confirmed yet. The server may already have it.");
  expect(labels(h.dialogs[0])).toEqual(["Switch and discard"]);
  press(h.dialogs[0], "Switch and discard");
  expect([await asked, unsavedChanges().count]).toEqual([true, 0]);
});

it("says so when the phone does not let go of the changes, which then wait on the welcome page", async () => {
  await waitingChange();
  const asked = requestSignOut(authClient);
  const question = await dialog(1);
  disk.beforeWrite(() => { throw new Error("disk I/O error"); });
  press(question, "Sign out and discard");
  await asked;
  disk.beforeWrite(undefined);
  expect(h.toast).toHaveBeenCalledExactlyOnceWith({ message: "Signed out, but this phone could not discard the changes. Discard them here." });
  expect([h.replace.mock.calls, keptChanges()]).toEqual([[["/(auth)/welcome"]], [{ count: 1, email: me.email, owner: me.id }]]);
  resumeChanges();
  await turn();
  expect(server.seen).toEqual([]);
});

it("does not switch the server when the phone does not let go of the changes", async () => {
  await waitingChange();
  const asked = confirmLeaving("Switch server?", "Switch and discard");
  const question = await dialog(1);
  disk.beforeWrite(() => { throw new Error("disk I/O error"); });
  press(question, "Switch and discard");
  expect(await asked).toBe(false);
  disk.beforeWrite(undefined);
  expect([h.toast.mock.calls, unsavedChanges().count]).toEqual([[[{ message: "This phone could not discard the changes, so they are still here. Try again." }]], 1]);
});

it("keeps the changes, and goes on sending them, when the phone cannot drop its session", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  await waitingChange();
  signOut.mockImplementationOnce(async (options) => {
    resumeChanges(); // Nothing goes out while the session is ending.
    await turn();
    expect(server.seen).toEqual([]);
    return stuck(options);
  });
  const asked = requestSignOut(authClient);
  press(await dialog(1), "Sign out and discard");
  await asked;
  expect(h.toast).toHaveBeenCalledExactlyOnceWith({ message: "This phone could not sign you out. Restart the app and try again." });
  expect([h.replace.mock.calls, unsavedChanges().titles, shownEvents().map(({ title }) => title).sort()]).toEqual([[], ["Dinner"], ["Dinner", "Report"]]);
  resumeChanges();
  await vi.waitFor(() => expect(server.rows.get(lunch.id)!.title).toBe("Dinner"));
  expect(server.writes).toBe(1);
});

it("sends nothing when the app shows nobody signed in although the session is still on the phone", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  await waitingChange();
  signOut.mockImplementationOnce(async (options) => { setChangeOwner(null); return stuck(options); });
  const asked = requestSignOut(authClient);
  press(await dialog(1), "Sign out and discard");
  await asked;
  resumeChanges();
  await turn();
  expect([server.seen, unsavedChanges().count, unsavedChanges().sendable]).toEqual([[], 1, false]);
});

it("leaves as soon as the phone has no session, and does not touch who signs in before the answer", async () => {
  await waitingChange();
  const gate = Promise.withResolvers<{ error: unknown }>();
  signOut.mockImplementationOnce(signOutWith(() => gate.promise));
  const asked = requestSignOut(authClient);
  press(await dialog(1), "Sign out and discard");
  await vi.waitFor(() => expect(h.replace).toHaveBeenCalledOnce());
  expect(keptChanges()).toEqual([]);
  await requestSignOut(authClient); // A second tap.
  cookie = "another session";
  setChangeOwner(me);
  load([lunch, report]);
  await waitingChange();
  gate.resolve({ error: null });
  await asked;
  expect([signOut.mock.calls.length, h.replace.mock.calls.length, unsavedChanges().count, useEventsStore.getState().events.length]).toEqual([1, 1, 1, 2]);
});

it("does not wait for ever for an edit behind a new event that gets no answer", async () => {
  h.fetch.mockImplementation(async () => lostBefore());
  await addEvent({ ...lunch, id: "00000000-0000-4000-8000-000000000199", revision: undefined, title: "New" }, api);
  await rename({ ...lunch, id: "00000000-0000-4000-8000-000000000199", revision: undefined, title: "New" }, "Newer");
  void requestSignOut(authClient);
  press(await dialog(1), "Send now");
  const again = await dialog(2);
  expect(unsavedChanges().count).toBe(2);
  again.cancel();
});

it.each([
  ["the network is gone", async () => { throw new TypeError("Network request failed"); }],
  ["the server fails", async () => ({ error: { status: 500 } })],
])("signs out on this phone and says so when %s", async (_, answer) => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  await waitingChange();
  signOut.mockImplementationOnce(signOutWith(answer));
  const asked = requestSignOut(authClient);
  press(await dialog(1), "Sign out and discard");
  await asked;
  expect(h.toast).toHaveBeenCalledExactlyOnceWith({ message: "Signed out on this phone only. The server could not be reached." });
  expect([h.replace.mock.calls, unsavedChanges().count]).toEqual([[["/(auth)/welcome"]], 0]);
});

it("does not say that somebody is signed out whose session is still on the phone", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  signOut.mockImplementationOnce(stuck);
  await requestSignOut(authClient);
  expect([h.toast.mock.calls, h.replace.mock.calls]).toEqual([[[{ message: "This phone could not sign you out. Restart the app and try again." }]], []]);
  signOut.mockImplementationOnce(stuck);
  await expect(recoverExpiredSession(authClient)).rejects.toThrow("still holds");
});

it("comes to the welcome page also when the session expired and the network is gone", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  signOut.mockImplementationOnce(signOutWith(async () => { throw new TypeError("Network request failed"); }));
  await recoverExpiredSession(authClient);
  expect([h.replace.mock.calls, h.toast.mock.calls]).toEqual([[["/(auth)/welcome"]], []]);
});
