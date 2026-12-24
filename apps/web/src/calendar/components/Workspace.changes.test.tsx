import { EventMutationError, TaskSchema, editedEvent, eventUpdateOperation, type Event, type EventWriteRequest, type Task } from "@musubi/types";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "~/api/http";
import { getServerOrigin, queryKeys } from "~/api/query-keys";
import type * as resources from "~/api/resources";
import { applyEventScope, createEvent, createTask, getEvents, patchTask, removeEvent, removeTask, updateEvent } from "~/api/resources";
import { useEventMutations } from "../event-mutations";
import { countUnsaved, stopChangeStores } from "../change-stores";
import { getEventStore } from "../event-store";
import { fixtureCalendars, fixtureEvents } from "../fixtures";
import { useTaskMutations } from "../task-mutations";
import { useEventStore, useTaskStore } from "../use-change-store";
import { useLeaveWarning } from "../use-leave-warning";
import { expandForView, getWorkspaceRange } from "../workspace-queries";
import { Workspace } from "./Workspace";

vi.mock("~/api/resources", async (original) => ({
  ...(await original<typeof resources>()),
  applyEventScope: vi.fn(), createEvent: vi.fn(), createTask: vi.fn(), getEvents: vi.fn(), patchTask: vi.fn(), removeEvent: vi.fn(), removeTask: vi.fn(), updateEvent: vi.fn(),
}));
vi.mock("~/auth/session-owner", () => ({ checkSessionOwner: async () => true, isSessionOwner: () => true }));
const federated = vi.hoisted((): { data?: { calendars: object[] } } => ({}));
vi.mock("../federated-workspace", () => ({ useFederatedWorkspace: () => federated }));

const USER = "alex";
const listKey = ["events", getServerOrigin(), USER, "range"];
const tasksKey = queryKeys.tasks(getServerOrigin(), USER);
const saved: Event = { ...fixtureEvents.find((event) => event.id === "project-sync")!, revision: 1 };
const zoned: Event = {
  ...saved,
  end: new Date("2026-07-06T09:00:00Z"),
  start: new Date("2026-07-06T08:00:00Z"),
  timeModel: { endLocal: "2026-07-06T10:00:00.000", kind: "zoned", startLocal: "2026-07-06T09:00:00.000", timeZone: "Europe/London" },
};
const refused = new ApiError("You can no longer edit this calendar.", 403);
const page = {
  config: {
    calendarVisibility: { hiddenCalendarIds: [], mode: "all" as const }, filters: [], icon: "house" as const, schemaVersion: 1 as const,
    view: { configVersion: 1 as const, id: "month" as const, showAdjacentDays: true },
  },
  createdAt: new Date("2026-07-01T00:00:00Z"), id: "my-calendar", isDefault: true, name: "My calendar", position: 0, revision: 1,
  updatedAt: new Date("2026-07-01T00:00:00Z"),
};
const onSignOut = vi.fn();
let client: QueryClient;

function App({ view = "month" }: { view?: "day" | "month" | "tasks" }) {
  const { data = [] } = useQuery<{ events: Event[] }, Error, Event[]>({ enabled: false, queryKey: listKey, select: (answer) => answer.events });
  const { snapshot, store } = useEventStore(USER);
  const { data: savedTasks = [] } = useQuery<{ tasks: Task[] }, Error, Task[]>({ enabled: false, queryKey: tasksKey, select: (answer) => answer.tasks });
  const { snapshot: taskChanges, store: taskStore } = useTaskStore(USER);
  const date = "2026-07-06";
  const baseEvents = store ? store.overlay(data, snapshot) : data;
  const mutations = useEventMutations(USER);
  const taskMutations = useTaskMutations(USER);
  const props = {
    activeView: view, calendars: fixtureCalendars, date, baseEvents, events: expandForView(baseEvents, getWorkspaceRange(date, view), view), isRefreshing: false,
    onApplyEventScope: mutations.applyEventScope, onCreateEvent: mutations.createEvent, onCreatePage: vi.fn(), onDateChange: vi.fn(),
    onPageChange: vi.fn(), onRemoveEvent: mutations.removeEvent, onSavePage: vi.fn(), onSignOut, onSplitSeries: mutations.splitSeries, onUpdateEvent: mutations.updateEvent,
    onCreateTask: taskMutations.createTask, onRemoveTask: taskMutations.removeTask, onUpdateTask: taskMutations.updateTask,
    onViewChange: vi.fn(), tasks: taskStore ? taskStore.overlay(savedTasks, taskChanges) : savedTasks, pageId: page.id, pages: [page],
    settings: { dateFormat: "dmy", defaultCalendarView: "month", notificationsOnByDefault: true, theme: "system", timeFormat: "24h", weekStartsOn: "monday" },
    user: { email: "alex@example.com", id: USER, name: "Alex" },
  } as unknown as ComponentProps<typeof Workspace>;
  return <Workspace {...props} />;
}

function open(event: Event, view?: "day" | "month" | "tasks") {
  client.setQueryData(listKey, { deletedIds: [], events: [event], serverTime: "now" });
  render(<QueryClientProvider client={client}><App view={view} /></QueryClientProvider>);
  return getEventStore(client, USER);
}

const rename = (store: ReturnType<typeof open>, title: string) =>
  act(async () => void store.update(editedEvent(saved, { ...saved, title })));
const region = () => document.querySelector("[data-unsaved-changes]")!;

beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(["server-capabilities", getServerOrigin()], { googleAvailability: false });
  client.setQueryData(queryKeys.calendars(getServerOrigin(), USER), fixtureCalendars);
  onSignOut.mockReset();
  for (const write of [applyEventScope, createEvent, createTask, patchTask, removeEvent, removeTask, updateEvent]) vi.mocked(write).mockReset().mockReturnValue(new Promise<never>(() => {}));
  vi.mocked(getEvents).mockReset().mockRejectedValue(new TypeError("Failed to fetch"));
});
afterEach(() => {
  vi.useRealTimers();
  delete federated.data;
  stopChangeStores(client);
});

describe("a change that was not saved", () => {
  it("is explained once, keeps what was entered and can be sent again", async () => {
    const user = userEvent.setup();
    const store = open(saved);
    expect(region().textContent).toBe("");
    vi.mocked(updateEvent).mockRejectedValueOnce(refused);
    await rename(store, "Planning");
    expect(screen.getByText("Project sync")).toBeTruthy();
    expect(region().textContent).toMatch(/^“Project sync” was not saved\. ./);
    expect(region().getAttribute("aria-live")).toBe("polite");
    expect(screen.queryByRole("alert")).toBeNull();

    await user.click(screen.getByRole("button", { name: "Review" }));
    const dialog = within(screen.getByRole("dialog", { name: "Unsaved changes" }));
    expect(dialog.getByText("Planning")).toBeTruthy();
    await user.click(dialog.getByRole("button", { name: "Try again: Project sync" }));
    expect(updateEvent).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByText("Planning")).toBeTruthy();
    expect(document.activeElement?.tagName).toBe("MAIN");
    expect(region().textContent).toBe("");
  });

  it("names a refused deletion as one and deletes only when asked to", async () => {
    const user = userEvent.setup();
    const store = open(saved);
    vi.mocked(removeEvent).mockRejectedValueOnce(refused);
    await act(async () => void store.remove(saved));
    expect(screen.getByText("Project sync")).toBeTruthy();
    expect(region().textContent).toMatch(/^“Project sync” was not deleted\. ./);
    await user.click(screen.getByRole("button", { name: "Review" }));
    const dialog = within(screen.getByRole("dialog", { name: "Unsaved changes" }));
    expect(dialog.getByRole("heading", { name: "Delete “Project sync”" })).toBeTruthy();
    expect(dialog.queryByRole("button", { name: /^Try again/ })).toBeNull();
    expect(dialog.getByRole("button", { name: "Keep event: Project sync" })).toBeTruthy();
    expect(removeEvent).toHaveBeenCalledOnce();
    await user.click(dialog.getByRole("button", { name: "Delete again: Project sync" }));
    expect(removeEvent).toHaveBeenCalledTimes(2);
  });

  it("asks for a reload when the server refuses this version, until a change is saved or given up", async () => {
    const user = userEvent.setup();
    const store = open(saved);
    vi.mocked(updateEvent).mockRejectedValue(new ApiError("Update Musubi.", 426));
    await rename(store, "Planning");
    expect(region().textContent).toMatch(/^Your changes could not be saved\. Reload the page\./);
    await user.click(screen.getByRole("button", { name: "Review" }));
    const dialog = within(screen.getByRole("dialog", { name: "Unsaved changes" }));
    expect(dialog.getByText(/Reload the page\./)).toBeTruthy();
    expect(dialog.getByText("Planning")).toBeTruthy();
    expect(dialog.getByRole("button", { name: "Reload" })).toBeTruthy();
    expect(dialog.getByRole("button", { name: "Try again: Project sync" })).toBeTruthy();
    await user.click(dialog.getByRole("button", { name: "Discard: Project sync" }));
    expect(region().textContent).toBe("");
  });

  it("shares one notice with the others", async () => {
    const store = open(saved);
    const other: Event = { ...fixtureEvents.find((event) => event.id === "client-call")!, revision: 1 };
    client.setQueryData(listKey, { deletedIds: [], events: [saved, other], serverTime: "now" });
    vi.mocked(updateEvent).mockRejectedValue(refused);
    await rename(store, "Planning");
    await act(async () => void store.update(editedEvent(other, { ...other, title: "Call" })));
    expect(region().textContent).toBe("2 changes were not saved.");
    expect(screen.getAllByRole("button", { name: "Review" })).toHaveLength(1);
  });

  it("waits only for the calendar account that is busy, and sends a change of another calendar at once, once each", async () => {
    vi.useFakeTimers();
    const store = open(saved);
    const other: Event = { ...fixtureEvents.find((event) => event.id === "client-call")!, revision: 1 };
    client.setQueryData(listKey, { deletedIds: [], events: [saved, other], serverTime: "now" });
    const busy = EventMutationError.from({
      code: "provider-busy", error: "Calendar writing is temporarily unavailable. No changes were saved. Try again shortly.",
      localCommitted: false, retryAt: new Date(Date.now() + 60_000).toISOString(),
    }, 503);
    const sentIds = () => vi.mocked(updateEvent).mock.calls.map(([event]) => event.id);
    vi.mocked(updateEvent).mockImplementation(async (event) => {
      if (event.id === saved.id && sentIds().length === 1) throw busy;
      return { ...event, revision: 2 };
    });
    await rename(store, "Planning");
    await act(async () => void store.update(editedEvent(other, { ...other, title: "Call" })));
    await act(() => vi.advanceTimersByTimeAsync(59_000));
    expect(sentIds()).toEqual([saved.id, other.id]);
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(sentIds()).toEqual([saved.id, other.id, saved.id]);
  });

  // The server answers the same for a deleted event and for one the person may no longer see.
  it("says that an event is no longer available, shows what was entered and can create it again", async () => {
    const user = userEvent.setup();
    const store = open(saved);
    vi.mocked(updateEvent).mockRejectedValueOnce(new ApiError("Not found", 404));
    vi.mocked(createEvent).mockImplementation(async (event) => event);
    await rename(store, "Planning");
    expect(region().textContent).toMatch(/^“Project sync” was not saved\. No longer available\./);
    await user.click(screen.getByRole("button", { name: "Review" }));
    expect(within(screen.getByRole("dialog", { name: "Unsaved changes" })).getByText("Planning")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Create it again: Project sync" }));
    expect(vi.mocked(createEvent).mock.calls[0]![0]).toMatchObject({ calendars: ["studio"], title: "Planning" });
    await waitFor(() => expect(region().textContent).toBe(""));
  });
});

it("says once that another account's changes were left, and not what they were", async () => {
  client.setQueryData(listKey, { deletedIds: [], events: [saved], serverTime: "now" });
  const other = getEventStore(client, "someone-else");
  client.setQueryData(queryKeys.calendars(getServerOrigin(), "someone-else"), fixtureCalendars);
  client.setQueryData(["events", getServerOrigin(), "someone-else", "range"], { deletedIds: [], events: [saved], serverTime: "now" });
  expect(other.update(editedEvent(saved, { ...saved, title: "Planning" }))).toBeTruthy();
  const store = open(saved);
  expect(await screen.findByText("You are signed in to another account. 1 change may not have been saved.")).toBeTruthy();
  expect(screen.queryByText("Planning")).toBeNull();
  expect(store.getSnapshot().news).toBeUndefined();
});

describe("while something is not saved", () => {
  const leave = () => {
    const event = new window.Event("beforeunload", { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  };

  it("asks before the tab closes, and only then, whatever is on screen", async () => {
    const store = open(saved);
    cleanup();
    renderHook(() => useLeaveWarning(() => countUnsaved(client) > 0));
    expect(leave()).toBe(false);
    let answer!: (event: Event) => void;
    vi.mocked(updateEvent).mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    await rename(store, "Planning");
    expect(leave()).toBe(true);
    await act(async () => answer({ ...saved, revision: 2, title: "Planning" }));
    expect(leave()).toBe(false);
  });

  it("asks before signing out", async () => {
    const user = userEvent.setup();
    const store = open(saved);
    await rename(store, "Planning");
    await user.click(screen.getByRole("button", { name: /Alex/ }));
    await user.click(await screen.findByRole("menuitem", { name: /Sign out/ }));
    const question = within(await screen.findByRole("dialog", { name: "Sign out without saving?" }));
    expect(question.getByText("1 change is not confirmed and will be discarded. The server may already have it.")).toBeTruthy();
    expect(onSignOut).not.toHaveBeenCalled();
    await user.click(question.getByRole("button", { name: "Sign out" }));
    expect(onSignOut).toHaveBeenCalledOnce();
  });

  it("says that the server may have what it refused only for the version of the app", async () => {
    const user = userEvent.setup();
    const store = open(saved);
    const upgrade = new ApiError("Update Musubi.", 426);
    vi.mocked(updateEvent).mockRejectedValueOnce(new TypeError("Failed to fetch")).mockRejectedValue(upgrade);
    vi.mocked(getEvents).mockRejectedValue(upgrade);
    await rename(store, "Planning");
    await act(async () => store.resume());
    expect(region().textContent).toMatch(/^Your changes may not have been saved\. Reload the page\./);
    await user.click(screen.getByRole("button", { name: /Alex/ }));
    await user.click(await screen.findByRole("menuitem", { name: /Sign out/ }));
    const question = within(await screen.findByRole("dialog", { name: "Sign out without saving?" }));
    expect(question.getByText("1 change is not confirmed and will be discarded. The server may already have it.")).toBeTruthy();
  });

  it("does not say that the server may have what it refused", async () => {
    const user = userEvent.setup();
    const store = open(saved);
    vi.mocked(updateEvent).mockRejectedValueOnce(refused);
    await rename(store, "Planning");
    await user.click(screen.getByRole("button", { name: /Alex/ }));
    await user.click(await screen.findByRole("menuitem", { name: /Sign out/ }));
    const question = within(await screen.findByRole("dialog", { name: "Sign out without saving?" }));
    expect(question.getByText("1 change is not saved and will be discarded.")).toBeTruthy();
  });
});

describe("moving an event with a civil time", () => {
  const block = (id: string) => document.querySelector<HTMLElement>(`[data-time-event="${id}"]`)!;
  const nudge = async (id: string) => {
    const target = block(id);
    await act(async () => void fireEvent.keyDown(target, { altKey: true, key: "ArrowDown" }));
  };

  it("sends the new time in the event's own zone", async () => {
    open(zoned, "day");
    await nudge(zoned.id);
    const [sent] = vi.mocked(updateEvent).mock.calls[0]!;
    expect(sent).toMatchObject({ timeEdit: { kind: "zoned", startLocal: "2026-07-06T09:15:00.000", timeZone: "Europe/London" } });
    expect(await screen.findByText(/^Project sync now /)).toBeTruthy();
  });

  it("moves one occurrence through its series and waits for the server", async () => {
    const series: Event = { ...zoned, id: "00000000-0000-4000-8000-000000000712", recurrence: "RRULE:FREQ=DAILY;COUNT=1" };
    open(series, "day");
    await nudge(`${series.id}_${series.start.getTime()}`);
    await userEvent.setup().click(await screen.findByRole("button", { name: "This event" }));
    expect(vi.mocked(applyEventScope).mock.calls[0]![1]).toMatchObject({
      action: "update", expectedRevision: 1, scope: "occurrence", time: { startLocal: "2026-07-06T09:15:00.000", timeZone: "Europe/London" },
    });
    expect(updateEvent).not.toHaveBeenCalled();
    expect(screen.queryByText(/^Project sync now /)).toBeNull();
  });

  it("puts the reason in the place of the acknowledgement when refused", async () => {
    open(zoned, "day");
    let refuse!: (cause: unknown) => void;
    vi.mocked(updateEvent).mockReturnValueOnce(new Promise((_, reject) => { refuse = reject; }));
    await nudge(zoned.id);
    expect(await screen.findByText(/^Project sync now /)).toBeTruthy();
    await act(async () => refuse(refused));
    expect(screen.queryByText(/^Project sync now /)).toBeNull();
    expect(region().textContent).toMatch(/was not saved/);
  });
});

describe("creating an event", () => {
  const create = async (title: string) => {
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Create event, meeting or task" }));
    await user.click(screen.getByRole("menuitem", { name: "Event" }));
    await user.type(screen.getByRole("textbox", { name: "Event title" }), title);
    await user.click(within(screen.getByRole("dialog", { name: "Create event" })).getByRole("button", { name: "Create" }));
  };

  it("shows the event and closes the form before the server answers", async () => {
    open(saved);
    let answer!: (event: Event) => void;
    vi.mocked(createEvent).mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    await create("Release check");
    expect(screen.queryByRole("dialog", { name: "Create event" })).toBeNull();
    expect(screen.getByText("Release check")).toBeTruthy();
    expect(screen.getByText("Event created.")).toBeTruthy();
    await act(async () => answer({ ...(vi.mocked(createEvent).mock.calls[0]![0] as Event), revision: 1 }));
    expect(screen.getAllByText("Release check")).toHaveLength(1);
    expect(region().textContent).toBe("");
  });

  it("takes the event away and says why when it is refused, and can send it again", async () => {
    open(saved);
    vi.mocked(createEvent).mockRejectedValueOnce(refused);
    await create("Release check");
    expect(screen.queryByText("Release check")).toBeNull();
    expect(screen.queryByText("Event created.")).toBeNull();
    expect(region().textContent).toMatch(/^“Release check” was not saved\. ./);
    vi.mocked(createEvent).mockImplementation(async (event) => ({ ...event, revision: 1 }) as Event);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Review" }));
    const dialog = within(screen.getByRole("dialog", { name: "Unsaved changes" }));
    expect(dialog.getByText("Title")).toBeTruthy();
    expect(dialog.queryByText("Colour")).toBeNull();
    await user.click(dialog.getByRole("button", { name: "Try again: Release check" }));
    expect(await screen.findByText("Release check")).toBeTruthy();
    expect(region().textContent).toBe("");
  });
});

/**
 * Production leaves EVENT_TIME_EDITS_ENABLED off, so events of connected
 * calendars have no time model and every move is a content patch.
 */
describe("moving an event of a connected calendar", () => {
  const linked: Event = { ...saved, end: zoned.end, start: zoned.start, timeModel: null };
  const start = new Date("2026-07-06T08:15:00Z");
  const end = new Date("2026-07-06T09:15:00Z");
  const moved = { ...linked, end, revision: 2, start };
  const block = () => document.querySelector<HTMLElement>(`[data-time-event="${linked.id}"]`)!;
  const top = () => block().style.getPropertyValue("--event-top");
  const nudge = () => act(async () => void fireEvent.keyDown(block(), { altKey: true, key: "ArrowDown" }));
  const answer = () => {
    let settle!: { reject: (cause: unknown) => void; resolve: (event: Event) => void };
    vi.mocked(updateEvent).mockReturnValueOnce(new Promise((resolve, reject) => { settle = { reject, resolve }; }));
    return settle;
  };

  it("shows at once and sends the instants as a patch", async () => {
    const server = answer();
    open(linked, "day");
    const before = top();
    await nudge();
    const after = top();
    expect(after).not.toBe(before);
    const [sent] = vi.mocked(updateEvent).mock.calls[0]!;
    expect(eventUpdateOperation(sent)).toEqual({
      body: {
        expectedRevision: 1, id: linked.id, patch: { end, start },
        scopeEdit: { creates: [], updates: [{ expectedRevision: 1, id: linked.id, patch: { end, start } }] },
      },
      method: "PATCH", path: "/events",
    });
    await act(async () => server.resolve(moved));
    expect(top()).toBe(after);
    expect(region().textContent).toBe("");
  });

  it("stays moved when it was saved here but not yet in the other calendar", async () => {
    const server = answer();
    open(linked, "day");
    await nudge();
    const after = top();
    await act(async () => server.reject(new EventMutationError("Google did not confirm the change.", true, moved, "provider", 502)));
    expect(top()).toBe(after);
    expect(screen.getByText("Google did not confirm the change.")).toBeTruthy();
  });

  it("goes back with the reason when the other calendar refuses it", async () => {
    const server = answer();
    open(linked, "day");
    const before = top();
    await nudge();
    await act(async () => server.reject(new ApiError("Only the organizer can move this event.", 400)));
    expect(top()).toBe(before);
    expect(region().textContent).toMatch(/was not saved/);
  });
});

describe("moving one occurrence out of a series", () => {
  const whole = "RRULE:FREQ=DAILY;COUNT=2";
  const series: Event = { ...saved, id: "00000000-0000-4000-8000-000000000711", end: zoned.end, recurrence: whole, start: zoned.start, timeModel: null };
  const done = "Project sync now 10:15–11:15.";
  const blocks = () => document.querySelectorAll("[data-time-event]").length;
  /** The server holds the series; an answer to a new event is given by the test. */
  const move = async () => {
    const held = { event: series };
    vi.mocked(updateEvent).mockImplementation(async (event) => {
      held.event = { ...held.event, ...(event as EventWriteRequest).contentPatch, revision: held.event.revision! + 1 };
      return held.event;
    });
    let answer!: { reject: (cause: unknown) => void; resolve: (event: Event) => void };
    vi.mocked(createEvent).mockImplementation(() => new Promise((resolve, reject) => { answer = { reject, resolve }; }));
    open(series, "day");
    expect(blocks()).toBe(1);
    const block = document.querySelector<HTMLElement>("[data-time-event]")!;
    await act(async () => void fireEvent.keyDown(block, { altKey: true, key: "ArrowDown" }));
    await userEvent.setup().click(await screen.findByRole("button", { name: "This event" }));
    await waitFor(() => expect(createEvent).toHaveBeenCalledOnce());
    return { held, reject: (cause: unknown) => act(async () => answer.reject(cause)), resolve: (event: Event) => act(async () => answer.resolve(event)) };
  };
  const sent = (index: number) => vi.mocked(createEvent).mock.calls[index]![0] as Event;

  it("says it is done only when the server has both, and can be taken back", async () => {
    const { held, resolve } = await move();
    expect(held.event.recurrence).toContain("EXDATE");
    expect(blocks()).toBe(1);
    expect(screen.queryByText(done)).toBeNull();
    await resolve({ ...sent(0), revision: 1 });
    expect(await screen.findByText(done)).toBeTruthy();
    expect(blocks()).toBe(1);
    await userEvent.setup().click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(removeEvent).toHaveBeenCalledOnce());
    expect(held.event.recurrence).toBe(whole);
  });

  it("writes and says nothing when the question is closed", async () => {
    open(series, "day");
    await act(async () => void fireEvent.keyDown(document.querySelector("[data-time-event]")!, { altKey: true, key: "ArrowDown" }));
    await userEvent.setup().click(await screen.findByRole("button", { name: "Close change recurring event dialog" }));
    expect(updateEvent).not.toHaveBeenCalled();
    expect(screen.queryByText(/ now /)).toBeNull();
  });

  it("goes back into the series when it is refused, and can be sent again", async () => {
    const { held, reject, resolve } = await move();
    await reject(refused);
    await waitFor(() => expect(region().textContent).toMatch(/was not saved/));
    expect(region().textContent).toContain("The series is as it was.");
    expect(screen.queryByText(done)).toBeNull();
    expect(held.event).toMatchObject({ recurrence: whole, revision: 3 });
    expect(blocks()).toBe(1);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Review" }));
    await user.click(screen.getByRole("button", { name: "Try again: Project sync" }));
    await waitFor(() => expect(createEvent).toHaveBeenCalledTimes(2));
    expect(held.event.recurrence).toContain("EXDATE");
    expect(sent(1)).toEqual(sent(0));
    await resolve({ ...sent(1), revision: 1 });
    expect(region().textContent).toBe("");
    expect(blocks()).toBe(1);
  });

  it("stays on screen and waits when the answer is lost", async () => {
    const { held, reject, resolve } = await move();
    await reject(new TypeError("Failed to fetch"));
    // The first repeat goes out by itself.
    await waitFor(() => expect(createEvent).toHaveBeenCalledTimes(2));
    await reject(new TypeError("Failed to fetch"));
    expect(region().textContent).toBe("Waiting for the server. 1 change not saved yet.");
    expect(screen.queryByText(done)).toBeNull();
    expect(blocks()).toBe(1);
    await userEvent.setup().click(screen.getByRole("button", { name: "Try now" }));
    await waitFor(() => expect(createEvent).toHaveBeenCalledTimes(3));
    for (const call of vi.mocked(createEvent).mock.calls) expect(call).toEqual(vi.mocked(createEvent).mock.calls[0]);
    expect(held.event.revision).toBe(2);
    await resolve({ ...sent(2), revision: 1 });
    expect(await screen.findByText(done)).toBeTruthy();
  });

  it("keeps the offer to try again until it is taken, on a server that is not this one", async () => {
    federated.data = { calendars: series.calendars.map((id) => ({ accountId: "connection", id, provider: "musubi" })) };
    const { reject } = await move();
    vi.useFakeTimers();
    await reject(new TypeError("Failed to fetch"));
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    act(() => void vi.advanceTimersByTime(60_000));
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(createEvent).toHaveBeenCalledTimes(2);
  });
});

describe("a change of a task", () => {
  const task = TaskSchema.parse({ calendarID: "studio", creatorID: USER, id: "checklist", revision: 1, title: "Release checklist" });
  const openTasks = (tasks = [task]) => {
    client.setQueryData(tasksKey, { tasks });
    return open(saved, "tasks");
  };
  const choose = async (user: ReturnType<typeof userEvent.setup>, status: string) => {
    await user.click(screen.getByRole("combobox", { name: "Status of Release checklist" }));
    await user.click(screen.getByRole("option", { name: status }));
  };

  it("moves the task at once and does not stand in the way of the next one", async () => {
    const user = userEvent.setup();
    openTasks();
    await choose(user, "In progress");
    expect(screen.getByRole("heading", { name: "In progress 1" })).toBeTruthy();
    await choose(user, "Completed");
    expect(screen.getByRole("heading", { name: "Completed 1" })).toBeTruthy();
    expect(patchTask).toHaveBeenCalledOnce();
  });

  it("goes back when refused and shares the notice with events", async () => {
    const user = userEvent.setup();
    const store = openTasks();
    vi.mocked(updateEvent).mockRejectedValueOnce(refused);
    vi.mocked(patchTask).mockRejectedValueOnce(refused);
    await rename(store, "Planning");
    await choose(user, "In progress");
    await waitFor(() => expect(region().textContent).toBe("2 changes were not saved."));
    expect(screen.getByRole("heading", { name: "Needs action 1" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Review" }));
    const dialog = within(screen.getByRole("dialog", { name: "Unsaved changes" }));
    expect(dialog.getByRole("button", { name: "Try again: Project sync" })).toBeTruthy();
    await user.click(dialog.getByRole("button", { name: "Discard: Release checklist" }));
    expect(dialog.queryByText("Release checklist")).toBeNull();
    expect(region().textContent).toMatch(/^“Project sync” was not saved/);
  });

  it("shows a new task before the server has it and closes the editor", async () => {
    const user = userEvent.setup();
    openTasks([]);
    await user.click(screen.getByRole("button", { name: "Create task" }));
    await user.type(await screen.findByRole("textbox", { name: "Title" }), "Prepare slides");
    await user.click(screen.getByRole("button", { name: "Save task" }));
    expect(createTask).toHaveBeenCalledOnce();
    expect(screen.queryByRole("textbox", { name: "Title" })).toBeNull();
    expect(screen.getByRole("combobox", { name: "Status of Prepare slides" })).toBeTruthy();
  });
});
