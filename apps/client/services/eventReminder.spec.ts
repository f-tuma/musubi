import { beforeEach, expect, it, vi } from "vitest";
import { editedEvent, CalendarSchema, EventSchema, type Event, type ReminderRule } from "@musubi/types";
import { changesServer, lostAfter, lostBefore } from "@/test/changesServer";

const h = vi.hoisted(() => ({
  fetch: vi.fn(),
  inherited: undefined as unknown,
  own: {} as Record<string, unknown>,
  ruled: true,
  set: vi.fn(async (_event: unknown, _rule: unknown) => {}),
}));
vi.mock("@/contexts/ServerContext", () => ({ useServer: () => ({ apiUrl: "https://home.test", authClient: { $fetch: h.fetch } }) }));
vi.mock("@/components/ui/Toast", () => ({ showToast: vi.fn() }));
vi.mock("@/hooks/useRefreshData", () => ({ refreshEventData: vi.fn(async () => {}) }));
vi.mock("@/lib/signOut", () => ({ notifySessionExpired: vi.fn() }));
vi.mock("@/services/federation", () => ({ setHomeRequester: vi.fn(), remoteForCalendar: () => null }));
vi.mock("@/services/eventsCache", () => ({ cacheDeleteEvents: vi.fn(async () => {}), cacheUpsertEvents: vi.fn(async () => {}) }));
vi.mock("@/services/notifications", () => ({
  cancelEventNotification: vi.fn(async () => {}),
  effectiveReminderRule: ({ id }: Event) => h.own[id] ?? h.inherited,
  inheritedReminderRule: () => h.inherited,
  reminderRules: () => h.ruled ? { events: h.own } : null,
  setEventReminderRule: h.set,
  setReminderWriter: vi.fn(),
  syncScheduledReminders: vi.fn(async () => {}),
}));

const { useApi } = await import("./api");
const { endChanges, noteServerTime, resumeChanges, setChangeOwner } = await import("./changes");
const { addEvent, eventChanges, removeEvent, reminderChange, shownReminder, updateEvent } = await import("./eventChanges");
const { useCalendarsStore } = await import("@/store/useCalendarsStore");
const { useEventsStore } = await import("@/store/useEventsStore");

const minutes = (minutesBefore: number): ReminderRule => ({ allDay: null, minutesBefore });
const [ofCalendar, ofEvent, chosen] = [minutes(10), minutes(30), minutes(60)];
const calendar = CalendarSchema.parse({ id: "00000000-0000-4000-8000-000000000001", color: "red", creatorID: "me", members: [], name: "Home", role: "owner" });
const saved = EventSchema.parse({
  calendars: [calendar.id], color: "#7A8BA3", creatorID: "me", description: null, end: "2026-09-01T10:00:00Z", id: "00000000-0000-4000-8000-000000000002",
  isAllDay: false, isCanceled: false, location: null, organizer: "me", originCalendarID: calendar.id, recurrence: null, revision: 1,
  start: "2026-09-01T09:00:00Z", title: "Saved", url: null,
});
const server = changesServer("event");
const api = useApi();

/** An edit that no answer comes for, with the reminder chosen in the same form. */
async function waits(reminder?: ReminderRule | null) {
  server.next = [lostBefore, lostBefore, lostBefore];
  await updateEvent(editedEvent(saved, { ...saved, title: "Mine" }), api, { reminder });
  expect(eventChanges.isWaitingFor(saved.id)).toBe(true);
}

beforeEach(() => {
  setChangeOwner({ email: "me@example.test", id: "me@home", userId: "me" }); endChanges(); noteServerTime(new Date());
  server.reset(); vi.clearAllMocks();
  h.fetch.mockImplementation(server.fetch);
  Object.assign(h, { inherited: ofCalendar, own: {}, ruled: true });
  server.rows.set(saved.id, JSON.parse(JSON.stringify(saved)));
  useCalendarsStore.setState({ calendars: [calendar] });
  useEventsStore.getState().resetEvents(); useEventsStore.getState().loadEvents([saved]);
});

it("shows the reminder that waits with an event, and otherwise the one the server has", async () => {
  h.own[saved.id] = ofEvent;
  expect(shownReminder(saved)).toEqual(ofEvent);
  await waits(chosen);
  expect(shownReminder(saved)).toEqual(chosen);
});

it("shows the calendar's reminder when that is what waits, not the one the event still has", async () => {
  h.own[saved.id] = ofEvent;
  await waits(null);
  expect(shownReminder(saved)).toEqual(ofCalendar);
});

it.each([
  { name: "the calendar's, left alone", own: undefined, rule: ofCalendar, sets: undefined },
  { name: "the event's own, left alone", own: ofEvent, rule: { ...ofEvent }, sets: undefined },
  { name: "another one", own: ofEvent, rule: chosen, sets: chosen },
  { name: "a first one of its own", own: undefined, rule: chosen, sets: chosen },
  { name: "back to the calendar's", own: ofEvent, rule: ofCalendar, sets: null },
])("sets only a reminder that changes: $name", ({ own, rule, sets }) => {
  if (own) h.own[saved.id] = own;
  expect(reminderChange(saved, rule)).toEqual(sets);
});

it("compares with the reminder that waits, not with the one the server still has", async () => {
  h.own[saved.id] = ofEvent;
  await waits(chosen);
  expect([reminderChange(saved, { ...chosen }), reminderChange(saved, ofEvent), reminderChange(saved, ofCalendar)]).toEqual([undefined, ofEvent, null]);
});

it("always sets the choice while the rules of the server are not known", () => {
  h.ruled = false;
  expect([reminderChange(saved, chosen), reminderChange(saved, ofCalendar)]).toEqual([chosen, null]);
});

it("sets the reminder of an event that is not shown before it is saved", async () => {
  const series = { ...saved, id: "00000000-0000-4000-8000-000000000003", recurrence: "FREQ=WEEKLY", revision: undefined } as Event;
  await addEvent(series, api, { reminder: chosen });
  expect(h.set).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: series.id }), chosen);
});

it("asks for no reminder of a new event that was deleted before its answer came", async () => {
  server.remembersKeys = false;
  server.next = [lostAfter, lostBefore];
  const event = { ...saved, id: "00000000-0000-4000-8000-000000000004", revision: undefined } as Event;
  await addEvent(event, api, { reminder: chosen });
  server.remove(event.id);
  resumeChanges();
  await vi.waitFor(() => expect(eventChanges.store.getState().state.ops).toEqual([]));
  expect([h.set.mock.calls, eventChanges.waitingReminder(event.id)]).toEqual([[], undefined]);
});

it("keeps no reminder of an edit that was not taken", async () => {
  server.next = [lostBefore, lostBefore, lostBefore];
  await removeEvent(saved, api);
  await expect(updateEvent(editedEvent(saved, { ...saved, title: "Mine" }), api, { reminder: chosen })).rejects.toThrow("no longer available");
  expect(eventChanges.waitingReminder(saved.id)).toBeUndefined();
});
