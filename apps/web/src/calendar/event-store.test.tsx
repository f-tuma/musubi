import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen } from "@testing-library/react";
import { EventMutationError, editedEvent, type Calendar, type Event, type EventWriteRequest } from "@musubi/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "~/api/http";
import { getServerOrigin, queryKeys } from "~/api/query-keys";
import { applyEventScope, removeEvent, updateEvent } from "~/api/resources";
import { movedEvent, timeEditOf } from "./event-fields";
import { getEventStore, stopEventStores, type EventStore } from "./event-store";
import { isWaiting, useEventStore, useWaitingEvents } from "./use-event-store";

vi.mock("~/api/resources", () => ({ applyEventScope: vi.fn(), removeEvent: vi.fn(), updateEvent: vi.fn() }));

const USER = "user";
const listKey = ["events", getServerOrigin(), USER, "range"];
const saved = {
  calendars: ["home"], color: "#336699", description: null, end: new Date("2026-03-02T10:00:00Z"), id: "event",
  isAllDay: false, location: null, originCalendarID: "home", recurrence: null, revision: 1,
  start: new Date("2026-03-02T09:00:00Z"), title: "Standup", url: null,
} as unknown as Event;

type Call = { args: unknown[]; reject: (cause: unknown) => void; resolve: (value: unknown) => void };
let calls: Call[];
let client: QueryClient;
let store: EventStore;

const pending = (...args: unknown[]) => new Promise<never>((resolve, reject) => {
  calls.push({ args, reject, resolve: resolve as (value: unknown) => void });
});
const cached = () => client.getQueryData<{ events: Event[] }>(listKey)!.events;
const seen = () => store.overlay(cached(), store.getSnapshot());
const failed = () => store.failed(store.getSnapshot());
const rename = (title: string, from = saved) => editedEvent(from, { ...from, title });
const settle = () => act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
const conflict = (current: Event & { deletedAt?: Date }) =>
  new EventMutationError("Changed elsewhere.", false, current, "event-revision-conflict", 409);

function seed(events: Event[] = [saved]) {
  client.setQueryData(listKey, { deletedIds: [], events, serverTime: "now" });
}

beforeEach(() => {
  calls = [];
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData<Calendar[]>(queryKeys.calendars(getServerOrigin(), USER), [{ id: "home", role: "owner" } as Calendar]);
  seed();
  for (const write of [applyEventScope, removeEvent, updateEvent]) vi.mocked(write).mockReset().mockImplementation(pending);
  store = getEventStore(client, USER);
});
afterEach(() => {
  stopEventStores(client);
  vi.useRealTimers();
});

describe("a change of an event", () => {
  it("is seen at once while the cache keeps what the server sent", () => {
    store.update(rename("Planning"));
    expect(seen()[0]!.title).toBe("Planning");
    expect(cached()[0]!.title).toBe("Standup");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args[2]).toEqual(expect.any(String));
  });

  it("changes places with the saved event without an older frame between", async () => {
    const frames: string[] = [];
    function Probe() {
      const { snapshot, store: probed } = useEventStore(USER);
      frames.push(probed!.overlay(cached(), snapshot)[0]!.title);
      return null;
    }
    render(<QueryClientProvider client={client}><Probe /></QueryClientProvider>);
    act(() => void store.update(rename("Planning")));
    await act(async () => calls[0]!.resolve({ ...saved, revision: 2, title: "Planning" }));
    act(() => seed([{ ...saved, revision: 2, title: "Planning" }]));
    expect(frames[0]).toBe("Standup");
    expect(new Set(frames.slice(1))).toEqual(new Set(["Planning"]));
    expect(cached()[0]).toMatchObject({ revision: 2, title: "Planning" });
  });

  it("is not replaced by an older answer that arrives late", async () => {
    store.update(rename("Planning"));
    calls[0]!.resolve({ ...saved, revision: 2, title: "Planning" });
    await settle();
    seed([saved]);
    expect(seen()[0]).toMatchObject({ revision: 2, title: "Planning" });
  });

  it("can be undone before the server answers", async () => {
    const changed = store.update(rename("Planning"))!;
    store.update(editedEvent(changed, saved));
    expect(seen()[0]!.title).toBe("Standup");
    calls[0]!.resolve({ ...saved, revision: 2, title: "Planning" });
    await settle();
    expect(seen()[0]!.title).toBe("Standup");
    expect(calls[1]!.args[0]).toMatchObject({ contentPatch: { title: "Standup" }, revision: 2 });
    calls[1]!.resolve({ ...saved, revision: 3 });
    await settle();
    expect(seen()[0]).toMatchObject({ revision: 3, title: "Standup" });
    expect(failed()).toEqual([]);
  });

  it("moves an event in its own time zone", () => {
    const zoned = { ...saved, timeModel: { endLocal: "2026-03-02T04:00:00.000", kind: "zoned", startLocal: "2026-03-02T03:00:00.000", timeZone: "America/Chicago" } } as Event;
    seed([zoned]);
    const moved = store.update(movedEvent(zoned, new Date("2026-03-03T09:30:00Z"), new Date("2026-03-03T10:30:00Z"), "Europe/Prague"))!;
    expect(seen()[0]!.start.toISOString()).toBe("2026-03-03T09:30:00.000Z");
    expect(calls[0]!.args[0]).toMatchObject({
      timeEdit: { endLocal: "2026-03-03T04:30:00.000", kind: "zoned", startLocal: "2026-03-03T03:30:00.000", timeZone: "America/Chicago" },
    });
    const back: EventWriteRequest = { ...editedEvent(moved, zoned), timeEdit: timeEditOf(zoned) };
    store.update(back);
    expect(seen()[0]).toMatchObject({ start: zoned.start, timeModel: zoned.timeModel });
  });
});

describe("a change that is not taken", () => {
  it("shows the saved value again and keeps the draft with its reason", async () => {
    store.update(rename("Planning"));
    calls[0]!.reject(new ApiError("You can no longer edit this calendar.", 403));
    await settle();
    expect(seen()[0]!.title).toBe("Standup");
    expect(failed()).toMatchObject([{ op: { patch: { title: "Planning" }, state: "refused" } }]);
    expect(failed()[0]!.op.reason).toBeTruthy();
    store.retry(failed()[0]!);
    expect(seen()[0]!.title).toBe("Planning");
    expect(failed()).toEqual([]);
    expect(calls[1]!.args[2]).not.toBe(calls[0]!.args[2]);
  });

  it("goes on top of someone else's change of another field", async () => {
    store.update(rename("Planning"));
    calls[0]!.reject(conflict({ ...saved, location: "Room 2", revision: 5 }));
    await settle();
    expect(calls[1]!.args[0]).toMatchObject({ contentPatch: { title: "Planning" }, revision: 5 });
    expect(seen()[0]).toMatchObject({ location: "Room 2", title: "Planning" });
  });

  it("asks when someone else changed the same field", async () => {
    store.update(rename("Planning"));
    calls[0]!.reject(conflict({ ...saved, revision: 5, title: "Retro" }));
    await settle();
    expect(seen()[0]!.title).toBe("Retro");
    expect(failed()[0]!.op).toMatchObject({ patch: { title: "Planning" }, state: "conflict" });
    store.insist(failed()[0]!.op);
    expect(seen()[0]!.title).toBe("Planning");
    expect(calls[1]!.args[0]).toMatchObject({ revision: 5 });
  });

  it("offers the content again when the event was deleted", async () => {
    store.update(rename("Planning"));
    calls[0]!.reject(conflict({ ...saved, deletedAt: new Date(), revision: 5 }));
    await settle();
    expect(seen()).toEqual([]);
    const [change] = failed();
    expect(change!.op.state).toBe("gone");
    const copy = store.recreated(change!);
    expect(copy).toMatchObject({ calendars: ["home"], title: "Planning" });
    expect(copy.id).not.toBe(saved.id);
  });
});

describe("a lost answer", () => {
  it("is not a refusal: the change stays and the same key asks again", async () => {
    store.update(rename("Planning"));
    calls[0]!.reject(new TypeError("Failed to fetch"));
    await settle();
    calls[1]!.reject(new TypeError("Failed to fetch"));
    await settle();
    expect(calls).toHaveLength(2);
    expect(seen()[0]!.title).toBe("Planning");
    expect(failed()).toEqual([]);
    store.resume();
    expect(calls.map((call) => call.args[2])).toEqual(Array(3).fill(calls[0]!.args[2]));
    calls[2]!.resolve({ ...saved, revision: 2, title: "Planning" });
    await settle();
    expect(cached()[0]!.title).toBe("Planning");
  });

  it("waits for as long as the server asks", async () => {
    vi.useFakeTimers();
    store.update(rename("Planning"));
    calls[0]!.reject(new EventMutationError("Try later.", false, undefined, "event-write-pending", 503, Date.now() + 5_000));
    await vi.advanceTimersByTimeAsync(4_900);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(calls).toHaveLength(2);
  });
});

describe("deleting", () => {
  it("hides the event at once and brings it back when refused", async () => {
    store.remove(saved);
    expect(seen()).toEqual([]);
    expect(cached()).toHaveLength(1);
    calls[0]!.reject(new ApiError("Not allowed.", 403));
    await settle();
    expect(seen()).toHaveLength(1);
    expect(failed()[0]!.op).toMatchObject({ patch: null, state: "refused" });
  });

  it("waits for the server when the event stays in someone else's calendar", () => {
    const shared = { ...saved, calendars: ["home", "theirs"] } as Event;
    seed([shared]);
    expect(store.remove(shared)).toBeUndefined();
    expect(calls).toHaveLength(0);
  });
});

describe("what waits for the server", () => {
  const series = { ...saved, recurrence: "RRULE:FREQ=DAILY" } as Event;
  const cases: Array<[string, Event, (event: Event) => EventWriteRequest]> = [
    ["a new calendar", saved, (event) => editedEvent(event, { ...event, calendars: ["home", "other"] })],
    ["a new rule", saved, (event) => editedEvent(event, { ...event, recurrence: "RRULE:FREQ=DAILY" })],
    ["a new time of a series", series, (event) => editedEvent(event, { ...event, start: new Date("2026-03-02T08:00:00Z") })],
    ["a draft older than someone else's change", { ...saved, revision: 3 } as Event, () => rename("Planning")],
  ];
  it.each(cases)("%s", (_name, event, edit) => {
    seed([event]);
    expect(store.update(edit(event))).toBeUndefined();
    expect(calls).toHaveLength(0);
  });

  it("changes the content of a whole series at once", async () => {
    seed([series]);
    const request = { action: "update", expectedRevision: 1, operationID: "00000000-0000-4000-8000-000000000001", patch: { title: "Daily" }, scope: "series" } as const;
    expect(store.scope(series, request)).toBe(true);
    expect(seen()[0]!.title).toBe("Daily");
    calls[0]!.resolve({ deleted: [], events: [{ id: "event", revision: 2 }] });
    await settle();
    expect(seen()[0]!.title).toBe("Daily");
    seed([{ ...series, revision: 2, title: "Daily" }]);
    expect(seen()[0]).toMatchObject({ revision: 2, title: "Daily" });
  });

  it("queues behind the changes that are already on screen", async () => {
    store.update(rename("Planning"));
    const next = store.settled("event", 1);
    calls[0]!.resolve({ ...saved, revision: 2, title: "Planning" });
    await expect(next).resolves.toBe(2);
  });
});

it("marks a change only after a second", () => {
  vi.useFakeTimers();
  function Probe() {
    const { snapshot } = useEventStore(USER);
    return <p>{String(isWaiting(useWaitingEvents(snapshot), { id: "event_3" }))}</p>;
  }
  render(<QueryClientProvider client={client}><Probe /></QueryClientProvider>);
  act(() => void store.update(rename("Planning")));
  act(() => vi.advanceTimersByTime(900));
  expect(screen.getByText("false")).toBeTruthy();
  act(() => vi.advanceTimersByTime(200));
  expect(screen.getByText("true")).toBeTruthy();
});

it("sends and shows nothing more after signing out", async () => {
  store.update(rename("Planning"));
  store.update(rename("Retro"));
  stopEventStores(client);
  calls[0]!.resolve({ ...saved, revision: 2, title: "Planning" });
  await settle();
  expect(calls).toHaveLength(1);
  expect(getEventStore(client, USER)).not.toBe(store);
});
