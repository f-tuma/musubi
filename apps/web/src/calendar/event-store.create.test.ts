import { QueryClient } from "@tanstack/react-query";
import { act } from "@testing-library/react";
import { EventMutationError, editedEvent, type Event, type EventWriteRequest } from "@musubi/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "~/api/http";
import { getServerOrigin, queryKeys } from "~/api/query-keys";
import { createEvent, getEvents, removeEvent, updateEvent } from "~/api/resources";
import { getEventStore, stopEventStore, type EventStore } from "./event-store";

vi.mock("~/api/user-check", () => ({ serverChecksUser: () => true }));
vi.mock("~/auth/session-owner", () => ({ checkSessionOwner: async () => false, isSessionOwner: () => false }));
vi.mock("~/api/resources", () => ({ applyEventScope: vi.fn(), createEvent: vi.fn(), getEvents: vi.fn(), removeEvent: vi.fn(), updateEvent: vi.fn() }));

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
const lost = new TypeError("Failed to fetch");
const notAllowed = new ApiError("You can no longer edit this calendar.", 403);
/** The next answer of the list that the calendar itself reads. */
const read = (events: Event[]) =>
  act(async () => void await client.fetchQuery({ queryFn: () => ({ deletedIds: [], events, serverTime: "now" }), queryKey: listKey }));
const settle = () => act(async () => { for (let turn = 0; turn < 10; turn++) await Promise.resolve(); });

function seed(events: Event[]) {
  client.setQueryData(listKey, { deletedIds: [], events, serverTime: "now" });
}

beforeEach(() => {
  calls = [];
  client = new QueryClient();
  client.setQueryData(queryKeys.calendars(getServerOrigin(), USER), [{ id: "home", role: "owner" }]);
  seed([saved]);
  for (const write of [createEvent, removeEvent, updateEvent]) vi.mocked(write).mockReset().mockImplementation(pending);
  vi.mocked(getEvents).mockReset().mockRejectedValue(new TypeError("Failed to fetch"));
  store = getEventStore(client, USER);
});
afterEach(() => {
  stopEventStore(client);
  vi.useRealTimers();
});

describe("a new event", () => {
  const fresh = { ...saved, id: "new", revision: undefined, title: "Lunch" } as Event;
  const made = { ...fresh, revision: 1 } as Event;
  const ids = () => seen().map(({ id }) => id);
  const createdBefore = (code: string, current?: Event) => new EventMutationError("It was created before.", true, current, code, 409);
  const loseAll = async () => {
    for (let index = 0; index < calls.length; index++) {
      calls[index]!.reject(lost);
      await settle();
    }
  };

  it("is seen at once and sent as it was entered", () => {
    expect(store.create(fresh)).toMatchObject({ id: "new", revision: 0, title: "Lunch" });
    expect(ids()).toEqual(["event", "new"]);
    expect(cached()).toEqual([saved]);
    expect(createEvent).toHaveBeenCalledTimes(1);
    expect(calls[0]!.args).toEqual([{ ...fresh, timeModel: undefined }, undefined, { key: expect.any(String), userId: USER }]);
  });

  it("can be changed and deleted before the server answers", async () => {
    const shown = store.create(fresh)!;
    const renamed = store.update(rename("Late lunch", shown))!;
    expect(seen()[1]!.title).toBe("Late lunch");
    calls[0]!.resolve(made);
    await settle();
    expect(seen()[1]!.title).toBe("Late lunch");
    expect(calls[1]!.args[0]).toMatchObject({ contentPatch: { title: "Late lunch" }, revision: 1 });
    expect(store.remove(renamed)).toMatchObject({ id: "new", removed: true });
    expect(ids()).toEqual(["event"]);
    calls[1]!.resolve({ ...made, revision: 2, title: "Late lunch" });
    await settle();
    expect(removeEvent).toHaveBeenCalledWith(expect.objectContaining({ id: "new", revision: 2 }), undefined, expect.anything());
  });

  it("lets a write that waits for the server name the saved revision", async () => {
    store.create(fresh);
    const revision = store.settled("new", 0);
    calls[0]!.resolve(made);
    expect(await revision).toBe(1);
  });

  it("holds back a write that needs the event, and not because of a later edit", async () => {
    const exists = vi.fn();
    const shown = store.create(fresh)!;
    store.update(rename("Late lunch", shown));
    void store.created("new").then(exists);
    await settle();
    expect(exists).not.toHaveBeenCalled();
    calls[0]!.resolve(made);
    await settle();
    expect(calls).toHaveLength(2);
    expect(exists).toHaveBeenCalledOnce();
  });

  it("stays until a fresh list has it", async () => {
    store.create(fresh);
    calls[0]!.resolve(made);
    await settle();
    expect(ids()).toEqual(["event", "new"]);
    await read([saved, made]);
    expect(ids()).toEqual(["event", "new"]);
    expect(store.getSnapshot().held.size).toBe(0);
  });

  it.each([
    ["was refused", notAllowed, "You can no longer edit this calendar."],
    ["found no calendar", new ApiError("Calendar not found", 404), "Musubi could not create this event. Calendar not found"],
  ])("leaves the calendar when it %s, and is sent again as it was", async (_name, cause, reason) => {
    store.create(fresh);
    calls[0]!.reject(cause);
    await settle();
    expect(ids()).toEqual(["event"]);
    const [refused] = failed();
    expect(refused!.op).toMatchObject({ creates: true, state: "refused" });
    if (cause !== notAllowed) expect(refused!.op.reason).toBe(reason);
    store.retry(refused!);
    expect(ids()).toEqual(["event", "new"]);
    expect(calls[1]!.args[0]).toEqual(calls[0]!.args[0]);
  });

  it("is asked for with the same key and body after a lost answer", async () => {
    vi.useFakeTimers();
    store.create(fresh);
    calls[0]!.reject(lost);
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(ids()).toEqual(["event", "new"]);
    expect(calls[1]!.args).toEqual(calls[0]!.args);
  });

  it("is asked for in the same words also when a list has it already", async () => {
    vi.useFakeTimers();
    store.create(fresh);
    await loseAll();
    const asked = calls.length;
    await read([saved, { ...made, sequence: 4 } as Event]);
    expect(calls).toHaveLength(asked);
    await act(() => vi.advanceTimersByTimeAsync(4_000));
    expect(ids()).toEqual(["event", "new"]);
    expect(calls[asked]!.args).toEqual(calls[0]!.args);
    calls[asked]!.resolve(made);
    await settle();
    expect(store.getSnapshot().state.ops).toEqual([]);
    expect(seen()[1]).toMatchObject({ id: "new", revision: 1 });
  });

  it("shows what became of it when the first attempt was saved and changed since", async () => {
    store.create(fresh);
    calls[0]!.reject(createdBefore("event-create-changed", { ...made, revision: 3, title: "Theirs" }));
    await settle();
    expect(seen()[1]).toMatchObject({ revision: 3, title: "Theirs" });
    expect(failed()).toEqual([]);
    expect(store.getSnapshot().news).toBeUndefined();
  });

  it.each(["event-create-changed", "event-create-no-longer-active"])("is gone, and not asked for again, when it was deleted since: %s", async (code) => {
    store.create(fresh);
    calls[0]!.reject(createdBefore(code));
    await settle();
    expect(ids()).toEqual(["event"]);
    expect(store.getSnapshot().state.ops).toEqual([]);
    expect(store.getSnapshot().news).toBeUndefined();
    expect(calls).toHaveLength(1);
  });

  it("offers a later edit again when the event was deleted before it", async () => {
    store.update(rename("Late lunch", store.create(fresh)!));
    calls[0]!.reject(createdBefore("event-create-no-longer-active"));
    await settle();
    expect(ids()).toEqual(["event"]);
    expect(calls[1]!.args[0]).toMatchObject({ contentPatch: { title: "Late lunch" }, revision: 1 });
    calls[1]!.reject(new ApiError("Not found", 404));
    await settle();
    expect(failed()[0]!.op).toMatchObject({ patch: { title: "Late lunch" }, state: "gone" });
  });

  it.each<[string, Partial<EventWriteRequest>]>([
    ["a rule", { recurrence: "FREQ=DAILY" }],
    ["people", { hasAttendees: true }],
    ["a place in a series", { seriesID: "event" }],
    ["an original start", { originalStart: { kind: "instant", value: "2026-03-02T09:00:00Z" } }],
    ["a scope", { scopeEdit: { creates: [], updates: [] } }],
    ["a kind of time", { timeEdit: { endDate: "2026-03-03", kind: "all-day", startDate: "2026-03-02" } }],
    ["a civil time", { timeModel: { endLocal: "2026-03-02T10:00:00.000", kind: "floating", startLocal: "2026-03-02T09:00:00.000" } as Event["timeModel"] }],
    ["an identity that is already used", { id: "event" }],
  ])("lets the server go first with %s", (_name, patch) => {
    expect(store.create({ ...fresh, ...patch })).toBeUndefined();
    expect(calls).toEqual([]);
    expect(ids()).toEqual(["event"]);
  });

  it("lets the server go first without a network, and when it was entered before", () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValueOnce(false);
    expect(store.create(fresh)).toBeUndefined();
    expect(store.create(fresh)).toBeTruthy();
    expect(store.create(fresh)).toBeUndefined();
    expect(calls).toHaveLength(1);
  });
});
