import { beforeEach, expect, it, vi } from "vitest";
import { CalendarSchema, editedEvent, EventSchema, TaskSchema, type Event } from "@musubi/types";
import { changesServer, lostBefore, refuse } from "@/test/changesServer";

const h = vi.hoisted(() => ({ remind: vi.fn(async () => {}), confirm: vi.fn(), fetch: vi.fn(), version: "", refresh: vi.fn(async () => {}) }));
vi.mock("react", async (original) => ({ ...await original<typeof import("react")>(), useState: (value: unknown) => [value, vi.fn()] }));
vi.mock("@musubi/types", async (load) => ({ ...await load<typeof import("@musubi/types")>(), get PRODUCT_VERSION() { return h.version; } }));
vi.mock("react-native", () => ({ Alert: {}, Platform: { OS: "android" } }));
vi.mock("@/lib/confirm", () => ({ confirm: h.confirm }));
vi.mock("zustand", async (original) => ({ ...await original<typeof import("zustand")>(), useStore: (store: { getState: () => unknown }) => store.getState() }));
vi.mock("@/contexts/ServerContext", () => ({ useServer: () => ({
  apiUrl: "https://home.test", authClient: { $fetch: h.fetch, useSession: () => ({ data: { user: { id: "me" } } }) },
}) }));
vi.mock("@/components/ui/Toast", () => ({ showToast: vi.fn() }));
vi.mock("@/hooks/useRefreshData", () => ({ refreshEventData: h.refresh }));
vi.mock("@/lib/signOut", () => ({ notifySessionExpired: vi.fn() }));
vi.mock("@/services/federation", () => ({ setHomeRequester: vi.fn(), remoteForCalendar: () => null }));
vi.mock("@/services/notifications", () => ({ cancelEventNotification: vi.fn(async () => {}), setEventReminderRule: h.remind, setReminderWriter: vi.fn(), syncScheduledReminders: vi.fn(async () => {}) }));
vi.mock("@/services/eventsCache", () => ({ cacheDeleteEvents: vi.fn(async () => {}), cacheUpsertEvents: vi.fn(async () => {}) }));
vi.mock("@/services/tasksCache", () => ({ cacheDeleteTasks: vi.fn(), cacheGetTasks: () => null, cacheSetTasks: vi.fn() }));
vi.mock("@/store/useSettingsStore", () => ({ useSettingsStore: () => ({ dateFormat: "DMY", timeFormat: "24h" }) }));

const { useApi } = await import("@/services/api");
const { endChanges, noteServerTime, resumeChanges, setChangeOwner, unsavedChanges } = await import("@/services/changes");
const { addEvent, eventChanges, removeEvent, shownEvents, updateEvent } = await import("@/services/eventChanges");
const { changeTask } = await import("@/services/taskChanges");
const { resetTaskCollection, startTaskCollectionSync, taskCollectionScope } = await import("@/services/taskCollection");
const { useCalendarsStore } = await import("@/store/useCalendarsStore");
const { useEditComposerStore, useUnsavedTaskStore } = await import("@/store/useEventDetailStore");
const { useEventsStore } = await import("@/store/useEventsStore");
const { useTasksStore } = await import("@/store/useTasksStore");
const { useKeptChanges, useUnsavedChanges } = await import("./useUnsavedChanges");

const calendar = CalendarSchema.parse({ id: "00000000-0000-4000-8000-000000000001", color: "red", creatorID: "me", members: [], name: "Home", role: "owner" });
const saved = EventSchema.parse({
  calendars: [calendar.id], color: "#7A8BA3", creatorID: "me", description: null, end: "2026-09-01T10:00:00Z", id: "00000000-0000-4000-8000-000000000002",
  isAllDay: false, isCanceled: false, location: null, organizer: "me", originCalendarID: calendar.id, recurrence: null, revision: 1,
  start: "2026-09-01T09:00:00Z", title: "Lunch", url: null,
});
const task = TaskSchema.parse({ calendarID: calendar.id, creatorID: "me", id: "11111111-1111-4111-8111-111111111111", revision: 1, title: "Call" });
const server = changesServer("event");
const api = useApi();
const idle = () => vi.waitFor(() => expect(eventChanges.store.getState().state.ops.filter((op) => ["queued", "sending"].includes(op.state))).toEqual([]));
/** An edit without an editor: what a drag does. */
const edit = (patch: Partial<Event>) => updateEvent(editedEvent(saved, { ...saved, ...patch }), api, { keep: true }).catch(() => {});

beforeEach(() => {
  h.version = "1.0.0";
  setChangeOwner({ email: "me@example.test", id: "me@home", userId: "me" }); endChanges();
  server.reset(); useEventsStore.getState().resetEvents(); resetTaskCollection(); vi.clearAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  h.fetch.mockImplementation(server.fetch);
  h.refresh.mockImplementation(async () => useEventsStore.getState().loadEvents([...server.rows.values()].map((row) => EventSchema.parse(row)), { reconciled: true }));
  server.rows.set(saved.id, JSON.parse(JSON.stringify(saved)));
  useCalendarsStore.setState({ calendars: [calendar] });
  useEventsStore.getState().loadEvents([saved]);
});

it("says nothing while everything is saved or on its way", async () => {
  const pending = edit({ title: "Dinner" });
  expect(useUnsavedChanges()).toMatchObject({ entries: [], notice: undefined });
  await pending;
  expect(useUnsavedChanges()).toMatchObject({ entries: [], notice: undefined });
});

const tenMinutes = { allDay: null, minutesBefore: 10 };

it("names a reminder that was not set, and sets it by trying again", async () => {
  h.remind.mockRejectedValueOnce(Object.assign(new Error("No."), { status: 422 }));
  await updateEvent(editedEvent(saved, saved), api, { keep: true, reminder: tenMinutes }).catch(() => {});
  const { entries: [entry], notice } = useUnsavedChanges();
  expect(entry).toMatchObject({
    fields: [{ label: "Reminder", mine: "10 min" }], keep: { label: "Try again" }, title: "Reminder of “Lunch”",
  });
  expect(notice).toBe("The reminder of “Lunch” was not saved. No.");
  await entry.keep!.act();
  await idle();
  expect(h.remind).toHaveBeenLastCalledWith(expect.objectContaining({ id: saved.id }), tenMinutes);
  expect([useUnsavedChanges().entries, server.seen]).toEqual([[], []]);
});

it("offers only to discard a reminder whose event is gone", async () => {
  server.remove(saved.id);
  h.remind.mockRejectedValueOnce(Object.assign(new Error("Not found."), { status: 404 }));
  await updateEvent(editedEvent(saved, saved), api, { keep: true, reminder: tenMinutes }).catch(() => {});
  const [entry] = useUnsavedChanges().entries;
  expect(entry).toMatchObject({ drop: { label: "Discard" }, reason: "No longer available.", title: "Reminder of “Lunch”" });
  expect(entry.keep).toBeUndefined();
  await entry.drop.act();
  expect([useUnsavedChanges().entries, server.seen, h.remind.mock.calls.length]).toEqual([[], [], 1]);
});

it("names the reminder that waits with a change which was refused", async () => {
  server.next = [refuse(422)];
  await updateEvent(editedEvent(saved, { ...saved, title: "Dinner" }), api, { keep: true, reminder: null }).catch(() => {});
  expect(useUnsavedChanges().entries).toMatchObject([{ fields: [{ label: "Title", mine: "Dinner" }, { label: "Reminder", mine: "As in its calendar" }], title: "Lunch" }]);
  expect(h.remind).not.toHaveBeenCalled();
});

it("tells what was refused and why, and tries it again", async () => {
  server.next = [refuse(422, { message: "The title is not allowed." })];
  await edit({ title: "Dinner" });
  const { entries: [entry], notice } = useUnsavedChanges();
  expect(entry).toMatchObject({
    drop: { label: "Discard" }, fields: [{ label: "Title", mine: "Dinner" }], keep: { label: "Try again" },
    reason: expect.stringContaining("The title is not allowed."), title: "Lunch",
  });
  expect(notice).toBe(`“Lunch” was not saved. ${entry.reason}`);
  await entry.keep!.act();
  await idle();
  expect([useUnsavedChanges().entries, shownEvents()[0].title]).toEqual([[], "Dinner"]);
  expect(server.seen[0].key).not.toBe(server.seen[1].key);
});

/** Changes whose values the server refuses are from before an update of the app. */
async function refusedBeforeUpdate(...changes: (() => Promise<unknown>)[]) {
  for (const change of changes) {
    server.next = [refuse(400)];
    await change().catch(() => {});
    await idle();
  }
  h.version = "2.0.0";
  return useUnsavedChanges().entries;
}

it("opens the event with the values of an older version, and keeps the change until then", async () => {
  const [entry] = await refusedBeforeUpdate(() => edit({ title: "Dinner" }));
  expect(entry).toMatchObject({ drop: { label: "Discard" }, fields: [{ mine: "Dinner" }], keep: { label: "Enter it again", opens: true } });
  await entry.keep!.act();
  expect(useEditComposerStore.getState()).toMatchObject({
    prefilled: { id: saved.id, title: "Lunch" }, unsaved: { fields: [{ label: "Title", mine: "Dinner" }], op: { patch: { title: "Dinner" } } }, visible: true,
  });
  expect([useUnsavedChanges().entries.length, server.seen.length]).toEqual([1, 1]);
  await edit({ title: "Dinner" });
  expect([useUnsavedChanges().entries, shownEvents()[0].title]).toEqual([[], "Dinner"]);
});

it("does not open an event of an older version that the person may no longer edit", async () => {
  useCalendarsStore.setState({ calendars: [{ ...calendar, role: "viewer" }] });
  const [entry] = await refusedBeforeUpdate(() => edit({ title: "Dinner" }));
  expect(entry).toMatchObject({ drop: { label: "Discard" }, fields: [{ mine: "Dinner" }] });
  expect(entry.keep).toBeUndefined();
});

it("opens the task with the values of an older version, unless the person may no longer edit it", async () => {
  const scope = taskCollectionScope("https://home.test", "me");
  startTaskCollectionSync(scope, { getTasks: async () => [task], syncProviderCalendars: async () => undefined } as never);
  await vi.waitFor(() => expect(useTasksStore.getState()).toMatchObject({ refreshing: false, status: "ready" }));
  const [entry] = await refusedBeforeUpdate(() => changeTask(task, { status: "completed" }, { api, scope }));
  expect(entry).toMatchObject({ keep: { label: "Enter it again", opens: true }, title: "Call" });
  await entry.keep!.act();
  expect(useUnsavedTaskStore.getState().unsaved).toMatchObject({ fields: [{ label: "Status", mine: "Completed" }], op: { entity: task.id } });
  expect(useUnsavedChanges().entries).toHaveLength(1);
  useCalendarsStore.setState({ calendars: [{ ...calendar, role: "viewer" }] });
  expect(useUnsavedChanges().entries[0].keep).toBeUndefined();
});

it("creates and deletes again what an older version could not", async () => {
  const fresh = { ...saved, id: "00000000-0000-4000-8000-000000000003", revision: undefined, title: "New" };
  // The editor of the new event is closed, since the change waits for the server.
  noteServerTime(new Date());
  server.next = [lostBefore, lostBefore];
  await addEvent(fresh, api);
  const [created, removed] = await refusedBeforeUpdate(async () => { resumeChanges(); }, () => removeEvent(saved, api));
  expect([created.keep!.label, removed.keep!.label]).toEqual(["Create it again", "Delete again"]);
  await created.keep!.act();
  await removed.keep!.act();
  await idle();
  expect([useUnsavedChanges().entries, [...server.rows.values()].map(({ title }) => title)]).toEqual([[], ["New"]]);
});

it("names a refused deletion as one, and deletes only when asked to", async () => {
  server.next = [refuse(422)];
  await removeEvent(saved, api);
  await idle();
  const { entries: [entry], notice } = useUnsavedChanges();
  expect(entry).toMatchObject({ drop: { label: "Keep event" }, fields: [], keep: { label: "Delete again" }, title: "Delete “Lunch”" });
  expect(notice).toBe(`“Lunch” was not deleted. ${entry.reason}`);
  await entry.keep!.act();
  await idle();
  expect([server.rows.size, server.writes, useUnsavedChanges().entries]).toEqual([0, 1, []]);
});

it("keeps the event when its refused deletion is given up", async () => {
  server.next = [refuse(422)];
  await removeEvent(saved, api);
  await idle();
  await useUnsavedChanges().entries[0].drop.act();
  expect([shownEvents().map(({ title }) => title), useUnsavedChanges().entries, server.seen.length]).toEqual([["Lunch"], [], 1]);
});

it("discards a refused change without sending anything", async () => {
  server.next = [refuse(422)];
  await edit({ title: "Dinner" });
  await useUnsavedChanges().entries[0].drop.act();
  expect([useUnsavedChanges().entries, shownEvents()[0].title, server.seen.length]).toEqual([[], "Lunch", 1]);
});

it("shows both versions of a field that somebody else changed", async () => {
  server.change(saved.id, { title: "Brunch" });
  await edit({ title: "Dinner" });
  const [entry] = useUnsavedChanges().entries;
  expect(entry).toMatchObject({
    drop: { label: "Keep theirs" }, fields: [{ label: "Title", mine: "Dinner", theirs: "Brunch" }],
    keep: { label: "Use mine" }, reason: "Also changed elsewhere.",
  });
  await entry.keep!.act();
  await idle();
  expect([server.rows.get(saved.id)!.title, useUnsavedChanges().entries]).toEqual(["Dinner", []]);
});

it("asks again before it deletes what somebody else changed", async () => {
  server.change(saved.id, { title: "Brunch" });
  await removeEvent(saved, api);
  await idle();
  const [entry] = useUnsavedChanges().entries;
  expect(entry).toMatchObject({ drop: { label: "Keep event" }, fields: [], keep: { label: "Delete anyway" }, reason: "Changed elsewhere before it was deleted." });
  expect(server.rows.size).toBe(1);
  await entry.keep!.act();
  await idle();
  expect([server.rows.size, shownEvents()]).toEqual([0, []]);
});

it("creates an event again that is gone, with the person's change", async () => {
  server.remove(saved.id);
  await edit({ title: "Dinner" });
  const [entry] = useUnsavedChanges().entries;
  expect(entry).toMatchObject({ drop: { label: "Discard" }, keep: { label: "Create it again" }, reason: "No longer available." });
  await entry.keep!.act();
  expect(useUnsavedChanges().entries).toEqual([]);
  expect([...server.rows.values()]).toEqual([expect.objectContaining({ title: "Dinner" })]);
  expect(server.rows.has(saved.id)).toBe(false);
});

it("says without the title that a change waits for the person of an expired session, and discards it only after a question", async () => {
  expect(useKeptChanges()).toEqual([]);
  server.next = [refuse(422), refuse(422)];
  await edit({ title: "Dinner" });
  setChangeOwner(null);
  const [kept] = useKeptChanges();
  expect(kept.text).toBe("1 change is waiting for m•••@e•••.test to sign in.");
  kept.discard();
  const [{ message }, discard] = h.confirm.mock.calls[0];
  expect(message).toBe("1 change of m•••@e•••.test will be deleted from this phone and never sent.");
  expect(useKeptChanges()).toHaveLength(1);
  discard();
  expect([useKeptChanges(), unsavedChanges().count]).toEqual([[], 0]);
});

it("counts what waits for the server, and several failures together", async () => {
  server.next = [lostBefore, lostBefore];
  await edit({ title: "Dinner" });
  expect(useUnsavedChanges()).toMatchObject({ entries: [], notice: "Waiting for the server. 1 change not saved yet." });
  resumeChanges();
  await idle();
  expect(useUnsavedChanges().notice).toBeUndefined();

  const scope = taskCollectionScope("https://home.test", "me");
  startTaskCollectionSync(scope, { getTasks: async () => [task], syncProviderCalendars: async () => undefined } as never);
  await vi.waitFor(() => expect(useTasksStore.getState()).toMatchObject({ refreshing: false, status: "ready" }));
  server.next = [refuse(422), refuse(422)];
  await edit({ location: "Prague" });
  await changeTask(task, { status: "completed" }, { api, scope }).catch(() => {});
  const { entries, notice } = useUnsavedChanges();
  expect(notice).toBe("2 changes were not saved.");
  expect(entries.map(({ fields, title }) => [title, fields[0].label, fields[0].mine])).toEqual([["Dinner", "Location", "Prague"], ["Call", "Status", "Completed"]]);
});
