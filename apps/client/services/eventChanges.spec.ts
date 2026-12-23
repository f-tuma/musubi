import { beforeEach, expect, it, vi } from "vitest";
import { CalendarSchema, editedEvent, EventSchema, type Event } from "@musubi/types";
import { changesServer, held, lostAfter, lostBefore, refuse } from "@/test/changesServer";

const h = vi.hoisted(() => ({ fetch: vi.fn(), refresh: vi.fn(async () => {}), toast: vi.fn() }));
vi.mock("@/contexts/ServerContext", () => ({ useServer: () => ({ apiUrl: "https://home.test", authClient: { $fetch: h.fetch } }) }));
vi.mock("@/components/ui/Toast", () => ({ showToast: h.toast }));
vi.mock("@/hooks/useRefreshData", () => ({ refreshEventData: h.refresh }));
vi.mock("@/lib/signOut", () => ({ notifySessionExpired: vi.fn() }));
vi.mock("@/services/federation", () => ({ setHomeRequester: vi.fn(), remoteForCalendar: () => null }));
vi.mock("@/services/notifications", () => ({ cancelEventNotification: vi.fn(async () => {}), setReminderWriter: vi.fn(), syncScheduledReminders: vi.fn(async () => {}) }));
vi.mock("@/services/eventsCache", () => ({ cacheDeleteEvents: vi.fn(async () => {}), cacheUpsertEvents: vi.fn(async () => {}) }));

const { useApi } = await import("./api");
const { cacheDeleteEvents, cacheUpsertEvents } = await import("./eventsCache");
const { cancelEventNotification } = await import("./notifications");
const { endChanges, keptChanges, noteServerTime, resumeChanges, setChangeOwner, unsavedChanges } = await import("./changes");
const { addEvent, eventChanges, linkEvent, removeEvent, shownEvents, updateEvent } = await import("./eventChanges");
const { useCalendarsStore } = await import("@/store/useCalendarsStore");
const { confirmedEvents } = await import("@/store/unconfirmedEvents");
const { useEventsStore } = await import("@/store/useEventsStore");

const calendar = CalendarSchema.parse({ id: "00000000-0000-4000-8000-000000000001", color: "red", creatorID: "me", members: [], name: "Home", role: "owner" });
const saved = EventSchema.parse({
  calendars: [calendar.id], color: "#7A8BA3", creatorID: "me", description: null, end: "2026-09-01T10:00:00Z", id: "00000000-0000-4000-8000-000000000002",
  isAllDay: false, isCanceled: false, location: null, organizer: "me", originCalendarID: calendar.id, recurrence: null, revision: 1,
  start: "2026-09-01T09:00:00Z", title: "Saved", url: null,
});
const fresh = { ...saved, id: "00000000-0000-4000-8000-000000000003", revision: undefined, title: "New" } as Event;
const server = changesServer("event");
const api = useApi();
const me = { email: "me@example.test", id: "me@home", userId: "me" };
const store = () => useEventsStore.getState();
const shown = () => shownEvents().map((event) => event.title).sort();
const confirmed = () => confirmedEvents(store().events).map((event) => event.title).sort();
const failed = () => eventChanges.failed(eventChanges.store.getState().state);
const waiting = () => eventChanges.waiting(eventChanges.store.getState().state).length;
const edit = (patch: Partial<Event>, seen: Event = saved, options?: { keep: boolean }) => updateEvent(editedEvent(seen, { ...seen, ...patch }), api, options);
const outcome = (promise: Promise<unknown>) => promise.then(() => "saved", (error: Error) => error.message);
/** The editor may close: the change is on the phone and waits. */
const stored = async (promise: Promise<Event | void>) => eventChanges.isWaitingFor((await promise ?? fresh).id)
  && h.toast.mock.calls.at(-1)?.[0].message === "This event is stored on this phone and is sent when the server can be reached.";
const serverRows = () => [...server.rows.values()].map((row) => EventSchema.parse(row));
const refresh = async () => store().loadEvents(serverRows(), { reconciled: true });
const idle = () => vi.waitFor(() => expect(eventChanges.store.getState().state.ops.filter((op) => ["queued", "sending"].includes(op.state))).toEqual([]));

beforeEach(() => {
  setChangeOwner(me); endChanges(); noteServerTime(new Date());
  server.reset(); store().resetEvents(); vi.clearAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  h.fetch.mockImplementation(server.fetch); h.refresh.mockImplementation(refresh);
  server.rows.set(saved.id, JSON.parse(JSON.stringify(saved)));
  useCalendarsStore.setState({ calendars: [calendar] });
  store().loadEvents([saved]);
});

it("saves two quick edits of one event one after the other, without a conflict", async () => {
  const gate = held();
  server.next = [gate.fault];
  const one = outcome(edit({ title: "One" }));
  const two = outcome(edit({ title: "Two" }));
  const place = outcome(edit({ location: "Prague" }));
  expect(shownEvents()[0]).toMatchObject({ location: "Prague", title: "Two" });
  await vi.waitFor(() => expect(server.seen).toHaveLength(1));
  gate.release();
  expect(await Promise.all([one, two, place])).toEqual(["saved", "saved", "saved"]);
  expect(server.rows.get(saved.id)).toMatchObject({ location: "Prague", title: "Two" });
  expect(server.seen.map(({ body }) => body.expectedRevision)).toEqual(server.seen.map((_, index) => index + 1));
  // A later body never goes under the key of an earlier one.
  expect(new Set(server.seen.map(({ key }) => key)).size).toBe(server.seen.length);
  expect(server.seen.length).toBeGreaterThan(1);
});

it.each([true, false])("repeats an edit whose answer was lost once, and saves it once (server remembers keys: %s)", async (remembersKeys) => {
  server.remembersKeys = remembersKeys;
  server.next = [lostAfter];
  expect(await outcome(edit({ title: "Mine" }))).toBe("saved");
  expect([server.writes, server.seen.length, new Set(server.seen.map(({ key }) => key)).size]).toEqual([1, 2, 1]);
  expect([failed(), confirmed()]).toEqual([[], ["Mine"]]);
});

it.each([true, false])("creates one event when the form is saved again after lost answers (server remembers keys: %s)", async (remembersKeys) => {
  server.remembersKeys = remembersKeys;
  server.next = [lostAfter, lostBefore];
  expect(await stored(addEvent(fresh, api))).toBe(true);
  expect([shown(), confirmed(), waiting()]).toEqual([["New", "Saved"], ["Saved"], 1]);
  // The form is still open, and its next save changes the same event.
  expect(await stored(addEvent({ ...fresh, title: "Newer" }, api))).toBe(true);
  resumeChanges();
  await idle();
  expect(serverRows().map((event) => event.title).sort()).toEqual(["Newer", "Saved"]);
  const creates = server.seen.filter(({ method }) => method === "POST");
  expect([new Set(creates.map(({ key }) => key)).size, new Set(creates.map(({ body }) => JSON.stringify(body))).size]).toEqual([1, 1]);
});

it.each([true, false])("deletes once when the answer was lost (server remembers keys: %s)", async (remembersKeys) => {
  server.remembersKeys = remembersKeys;
  server.next = [lostAfter];
  await removeEvent(saved, api);
  await idle();
  expect([shown(), failed(), server.writes]).toEqual([[], [], 1]);
});

it("keeps a deleted event off the screen through a refresh, and in the cache until the server confirms", async () => {
  const gate = held();
  server.next = [gate.fault];
  await removeEvent(saved, api);
  expect(shown()).toEqual([]);
  await refresh();
  await store().localUpdateEvent({ ...saved, title: "Still there" });
  expect([shown(), confirmed()]).toEqual([[], ["Still there"]]);
  expect([vi.mocked(cacheDeleteEvents).mock.calls, vi.mocked(cancelEventNotification).mock.calls]).toEqual([[], []]);
  gate.release();
  await vi.waitFor(() => expect(cacheDeleteEvents).toHaveBeenCalledWith([saved.id]));
  expect([shown(), confirmed(), failed()]).toEqual([[], [], []]);
});

it("shows a deleted event again when the server refuses, with the reason", async () => {
  server.next = [refuse(403, { error: "You cannot delete this event." })];
  await removeEvent(saved, api);
  await vi.waitFor(() => expect(failed()).toHaveLength(1));
  expect(shown()).toEqual(["Saved"]);
  expect(failed()[0].op).toMatchObject({ patch: null, state: "refused" });
  eventChanges.retry(failed()[0].op);
  await idle();
  expect([shown(), failed(), server.writes]).toEqual([[], [], 1]);
});

it("deletes an event after the edit that is on its way", async () => {
  const gate = held();
  server.next = [gate.fault];
  const edited = outcome(edit({ title: "Mine" }));
  await removeEvent(saved, api);
  gate.release();
  expect(await edited).toBe("saved");
  await idle();
  expect(server.seen.map(({ body, method }) => [method, body.expectedRevision])).toEqual([["PATCH", 1], ["DELETE", 2]]);
  expect([shown(), failed()]).toEqual([[], []]);
});

it("keeps a refused edit in the open editor only, and saves the corrected one with a new key", async () => {
  server.next = [refuse(422, { error: "The title is too long.", message: "The title is too long." })];
  expect(await outcome(edit({ title: "Too long" }))).toContain("The title is too long.");
  expect([shown(), failed()]).toEqual([["Saved"], []]);
  expect(await outcome(edit({ title: "Short" }))).toBe("saved");
  expect(server.seen[0].key).not.toBe(server.seen[1].key);
  expect(confirmed()).toEqual(["Short"]);
});

it("reads the event again when its key was used for another body, instead of calling the change refused", async () => {
  // The server has the change already, but not under this body.
  server.next = [() => { server.change(saved.id, { title: "Mine" }); return refuse(409, { code: "event-mutation-duplicate", localCommitted: false })(); }];
  expect(await outcome(edit({ title: "Mine" }))).toBe("saved");
  expect(h.refresh).toHaveBeenCalledOnce();
  expect([confirmed(), failed(), server.seen.length]).toEqual([["Mine"], [], 1]);
});

it("does not write over somebody else's change of the same field", async () => {
  server.change(saved.id, { title: "Theirs" });
  expect(await outcome(edit({ title: "Mine" }))).toBe("Also changed elsewhere. Save again to use yours.");
  expect([server.writes, shown()]).toEqual([0, ["Theirs"]]);
  expect(await outcome(edit({ title: "Mine" }))).toBe("saved");
  expect(server.rows.get(saved.id)).toMatchObject({ revision: 3, title: "Mine" });
});

it("sends a waiting change once, however often the connection returns", async () => {
  server.next = [lostBefore, lostBefore];
  expect(await stored(edit({ title: "Mine" }))).toBe(true);
  // A later change of the same event waits behind it, and does not shorten its pause.
  expect(await outcome(edit({ location: "Prague" }, saved, { keep: true }))).toContain("is stored on this phone");
  expect(server.seen).toHaveLength(2);
  resumeChanges(); resumeChanges(); resumeChanges();
  await idle();
  expect([server.rows.get(saved.id)!.title, waiting(), failed()]).toEqual(["Mine", 0, []]);
  const writes = server.seen.filter(({ body }) => body.patch.title === "Mine");
  expect(new Set(writes.map(({ key }) => key)).size).toBe(1);
});

it("sends a write that waits for the server only after the earlier change, with its revision", async () => {
  const gate = held();
  server.next = [gate.fault, () => ({ data: JSON.parse(JSON.stringify({ ...saved, revision: 3 })), error: null })];
  const edited = outcome(edit({ title: "Mine" }));
  const linked = outcome(linkEvent(saved, "00000000-0000-4000-8000-000000000009", api));
  await vi.waitFor(() => expect(server.seen).toHaveLength(1));
  gate.release();
  expect(await Promise.all([edited, linked])).toEqual(["saved", "saved"]);
  expect(server.seen[1].body.expectedRevision).toBe(2);
});

it("names the account with every write, and takes a changed session for no answer", async () => {
  const changed = refuse(412, { code: "session-user-changed", error: "Another account", localCommitted: false });
  server.next = [changed, changed];
  expect(await stored(edit({ title: "Mine" }))).toBe(true);
  expect([server.seen.map(({ user }) => user), failed(), waiting()]).toEqual([["me", "me"], [], 1]);
});

it("never sends the changes of one account for another, and keeps them for the first one", async () => {
  server.next = [lostBefore, lostBefore];
  await edit({ title: "Mine" });
  setChangeOwner({ email: "other@example.test", id: "other@home", userId: "other" });
  resumeChanges();
  await edit({ location: "Prague" });
  expect(server.seen.slice(2)).toEqual([expect.objectContaining({ body: expect.objectContaining({ patch: { location: "Prague" } }), user: "other" })]);
  expect(shown()).toEqual(["Saved"]);
  expect(keptChanges()).toEqual([{ count: 1, email: "me@example.test", owner: "me@home" }]);
  setChangeOwner(me);
  expect([shown(), waiting()]).toEqual([["Mine"], 1]);
});

it("sends nothing after the changes end, and takes no late answer", async () => {
  const gate = held();
  server.next = [gate.fault];
  const edited = outcome(edit({ title: "Mine" }));
  await vi.waitFor(() => expect(server.seen).toHaveLength(1));
  expect(unsavedChanges()).toEqual({ asked: 1, count: 1, email: "me@example.test", sendable: true, titles: ["Mine"] });
  endChanges();
  expect(unsavedChanges().count).toBe(0);
  expect(await edited).toContain("The session ended");
  store().resetEvents();
  gate.release();
  await new Promise((resolve) => setTimeout(resolve));
  expect([store().events, vi.mocked(cacheUpsertEvents).mock.calls]).toEqual([[], []]);
});

it("asks once before it deletes an event that somebody changed after it was opened", async () => {
  server.change(saved.id, { title: "Theirs" });
  await refresh();
  expect(await outcome(removeEvent(saved, api))).toBe("Changed elsewhere before it was deleted. Delete again to remove it anyway.");
  expect([server.seen, shown()]).toEqual([[], ["Theirs"]]);
  expect(await outcome(removeEvent(saved, api))).toBe("saved");
  await idle();
  expect([server.rows.size, shown(), failed()]).toEqual([0, [], []]);
});

it("keeps an event on the screen until the server answers when it may only leave some of its calendars", async () => {
  const other = { ...calendar, id: "00000000-0000-4000-8000-000000000009", role: "viewer" as const };
  useCalendarsStore.setState({ calendars: [calendar, other] });
  const shared = { ...saved, calendars: [calendar.id, other.id] };
  store().loadEvents([shared]);
  const gate = held();
  server.next = [gate.fault];
  const removed = outcome(removeEvent(shared, api));
  await vi.waitFor(() => expect(server.seen).toHaveLength(1));
  expect([shown(), unsavedChanges().count]).toEqual([["Saved"], 0]);
  gate.release();
  expect(await removed).toBe("saved");
  expect(shown()).toEqual([]);
});

it("finds a new event on a server without keys that saved it, lost the answer and refuses the repeat", async () => {
  server.remembersKeys = false;
  server.next = [lostAfter, refuse(400, { message: "It exists already." })];
  expect(await outcome(addEvent(fresh, api))).toBe("saved");
  expect([server.writes, server.seen.length, confirmed(), failed()]).toEqual([1, 2, ["New", "Saved"], []]);
});

it.each([409, 502])("asks again with the same key when the server saved an event but does not say what it saved (%i)", async (status) => {
  const saysNothing = (run: () => unknown) => { run(); return refuse(status, { code: "provider-unavailable", localCommitted: true })(); };
  server.next = [saysNothing, saysNothing];
  expect(await stored(edit({ title: "Mine" }))).toBe(true);
  expect([waiting(), failed()]).toEqual([1, []]);
  resumeChanges();
  await idle();
  expect([server.writes, server.seen.length, new Set(server.seen.map(({ key }) => key)).size]).toEqual([1, 3, 1]);
  expect([waiting(), failed(), confirmed()]).toEqual([0, [], ["Mine"]]);
});

it("keeps the draft when the event was saved but not delivered, and says so", async () => {
  const committed = { ...saved, revision: 2, title: "Mine" };
  server.next = [refuse(409, { code: "provider-conflict", current: JSON.parse(JSON.stringify(committed)), error: "Saved locally.", localCommitted: true })];
  expect(await outcome(edit({ title: "Mine" }))).toBe("Saved locally.");
  expect([confirmed(), failed(), h.toast.mock.calls]).toEqual([["Mine"], [], []]);
  // Without an editor it is a message, and the change counts as saved.
  server.next = [refuse(409, { code: "provider-conflict", current: JSON.parse(JSON.stringify({ ...committed, location: "Prague", revision: 3 })), error: "Saved locally.", localCommitted: true })];
  expect(await outcome(edit({ location: "Prague" }, committed, { keep: true }))).toBe("saved");
  expect(h.toast).toHaveBeenCalledWith({ message: "Saved locally." });
});

it("repeats a creation with the same body, whatever a refresh brought in between", async () => {
  server.next = [lostAfter, lostBefore];
  expect(await stored(addEvent(fresh, api))).toBe(true);
  server.rows.set(fresh.id, { ...server.rows.get(fresh.id)!, organizer: "someone@example.test", sequence: 4 });
  await refresh();
  resumeChanges();
  await idle();
  expect([server.writes, server.seen.length, failed()]).toEqual([1, 3, []]);
  expect(new Set(server.seen.map(({ body, key }) => JSON.stringify([key, body]))).size).toBe(1);
});

it("sends a waiting edit once more, not a second one, when it is saved again", async () => {
  server.next = [lostAfter, lostBefore];
  expect(await stored(edit({ title: "Mine" }))).toBe(true);
  await refresh(); // Brings the person's own change, which is not somebody else's.
  expect(await outcome(edit({ title: "Mine" }))).toBe("saved");
  expect([server.writes, new Set(server.seen.map(({ key }) => key)).size]).toEqual([1, 1]);
});

it("asks once before an old draft goes over a newer change that a refresh brought", async () => {
  server.change(saved.id, { title: "Theirs" });
  await refresh();
  expect(await outcome(edit({ title: "Mine" }))).toBe("Also changed elsewhere. Save again to use yours.");
  expect([server.seen, shown()]).toEqual([[], ["Theirs"]]);
  expect(await outcome(edit({ title: "Mine" }))).toBe("saved");
  expect(serverRows()[0].title).toBe("Mine");
});

it("does not call a new event refused when it was saved and somebody deleted it since", async () => {
  server.next = [(run) => { run(); server.remove(fresh.id); return lostBefore(); }];
  server.remembersKeys = false;
  expect(await outcome(addEvent(fresh, api))).toBe("saved");
  expect([shown(), failed(), server.writes]).toEqual([["Saved"], [], 1]);
});

it("hides the changed occurrences of a series together with it", async () => {
  const occurrence = { ...saved, id: "00000000-0000-4000-8000-000000000004", seriesID: saved.id, title: "Occurrence" } as Event;
  store().loadEvents([saved, occurrence]);
  server.next = [refuse(403)];
  await removeEvent(saved, api);
  expect(shown()).toEqual([]);
  await idle();
  expect(shown()).toEqual(["Occurrence", "Saved"]);
});

it("does not show an edit as saved when the event is gone since, and tells the editor", async () => {
  server.next = [() => refuse(409, { code: "event-mutation-no-longer-active", error: "This change was saved, but its event is no longer available here.", localCommitted: true })()];
  expect(await outcome(edit({ title: "Mine" }))).toContain("no longer available");
  expect([shown(), confirmed(), failed()]).toEqual([[], [], []]);
});
