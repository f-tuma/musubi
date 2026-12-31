import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen } from "@testing-library/react";
import { EventMutationError, SESSION_USER_CHANGED_CODE, editedEvent, type Calendar, type Event, type EventWriteRequest } from "@musubi/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, ApiResponseError } from "~/api/http";
import type * as keys from "~/api/query-keys";
import { getServerOrigin, queryKeys } from "~/api/query-keys";
import { applyEventScope, getEvents, removeEvent, updateEvent } from "~/api/resources";
import { serverChecksUser } from "~/api/user-check";
import { checkSessionOwner, isSessionOwner } from "~/auth/session-owner";
import { movedEvent, timeEditOf } from "@musubi/calendar/event-fields";
import { getEventStore, stopEventStore, type EventStore } from "./event-store";
import { createSeriesSplit } from "./series-split";
import { isWaiting, useEventStore, useWaiting } from "./use-change-store";

vi.mock("~/api/query-keys", async (original) => {
  const actual = await original<typeof keys>();
  return { ...actual, getServerOrigin: vi.fn(actual.getServerOrigin) };
});
vi.mock("~/api/user-check", () => ({ serverChecksUser: vi.fn() }));
vi.mock("~/auth/session-owner", () => ({ checkSessionOwner: vi.fn(), isSessionOwner: vi.fn() }));
vi.mock("~/api/resources", () => ({ applyEventScope: vi.fn(), getEvents: vi.fn(), removeEvent: vi.fn(), updateEvent: vi.fn() }));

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
const comeBack = () => document.dispatchEvent(new window.Event("visibilitychange"));
const lost = new TypeError("Failed to fetch");
const notAllowed = new ApiError("You can no longer edit this calendar.", 403);
/** The next answer of the list that the calendar itself reads. */
const read = (events: Event[]) =>
  act(async () => void await client.fetchQuery({ queryFn: () => ({ deletedIds: [], events, serverTime: "now" }), queryKey: listKey }));
const settle = () => act(async () => { for (let turn = 0; turn < 10; turn++) await Promise.resolve(); });
const conflict = (current: Event & { deletedAt?: Date }) =>
  new EventMutationError("Changed elsewhere.", false, current, "event-revision-conflict", 409);

function seed(events: Event[] = [saved]) {
  client.setQueryData(listKey, { deletedIds: [], events, serverTime: "now" });
}

/** A change and its immediate repeat, both without an answer. */
async function losing() {
  store.update(rename("Planning"));
  calls[0]!.reject(lost);
  await settle();
  calls[1]!.reject(lost);
  await settle();
}

beforeEach(() => {
  calls = [];
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData<Calendar[]>(queryKeys.calendars(getServerOrigin(), USER), [{ id: "home", role: "owner" } as Calendar]);
  seed();
  for (const write of [applyEventScope, removeEvent, updateEvent]) vi.mocked(write).mockReset().mockImplementation(pending);
  vi.mocked(getEvents).mockReset().mockRejectedValue(new TypeError("Failed to fetch"));
  vi.mocked(serverChecksUser).mockReset().mockReturnValue(true);
  vi.mocked(isSessionOwner).mockReset().mockReturnValue(false);
  vi.mocked(checkSessionOwner).mockReset().mockResolvedValue(false);
  store = getEventStore(client, USER);
});
afterEach(() => {
  stopEventStore(client);
  vi.useRealTimers();
});

describe("a change of an event", () => {
  it("is seen at once while the cache keeps what the server sent", () => {
    store.update(rename("Planning"));
    expect(seen()[0]!.title).toBe("Planning");
    expect(cached()[0]!.title).toBe("Standup");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args[2]).toEqual({ key: expect.any(String), userId: USER });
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
    await settle();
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

  it("says that the event is no longer available to who changes or deletes it again", () => {
    store.remove(saved);
    expect(() => store.update(rename("Planning"))).toThrow("This event is no longer available. Refresh the calendar.");
    expect(() => store.remove(saved)).toThrow("This event is no longer available.");
  });

  it("waits for the server when the event stays in someone else's calendar", () => {
    const shared = { ...saved, calendars: ["home", "theirs"] } as Event;
    seed([shared]);
    expect(store.remove(shared)).toBeUndefined();
    expect(calls).toHaveLength(0);
  });
});

describe("deleting an event whose home this person cannot see", () => {
  it("waits for the server, which knows whether it lives on", () => {
    const visiting = { ...saved, originCalendarID: "theirs" } as Event;
    seed([visiting]);
    expect(store.remove(visiting)).toBeUndefined();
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
    return <p>{String(isWaiting(useWaiting(snapshot), { id: "event_3" }))}</p>;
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
  stopEventStore(client);
  calls[0]!.resolve({ ...saved, revision: 2, title: "Planning" });
  await settle();
  expect(calls).toHaveLength(1);
  expect(getEventStore(client, USER)).not.toBe(store);
});

describe("the account a change was made for", () => {
  it("does not send a waiting change for another account in the same tab", async () => {
    await losing();
    getEventStore(client, "someone-else");
    comeBack();
    await settle();
    expect(calls).toHaveLength(2);
    expect(seen()[0]!.title).toBe("Standup");
  });

  it("is named in every way of sending", async () => {
    store.update(rename("Planning"));
    const attempt = { key: expect.any(String) as string, userId: USER };
    expect(updateEvent).toHaveBeenLastCalledWith(expect.anything(), undefined, attempt);
    calls[0]!.resolve({ ...saved, revision: 2, title: "Planning" });
    await settle();
    store.scope({ ...saved, revision: 2 }, {
      action: "update", expectedRevision: 2, operationID: "00000000-0000-4000-8000-000000000001", patch: { title: "Daily" }, scope: "series",
    });
    expect(applyEventScope).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), undefined, attempt);
    calls[1]!.resolve({ deleted: [], events: [{ id: "event", revision: 3 }] });
    await settle();
    seed([{ ...saved, revision: 3 }]);
    store.remove({ ...saved, revision: 3 });
    expect(removeEvent).toHaveBeenLastCalledWith(expect.anything(), undefined, attempt);
  });

  it("is not told that the server refused when the session is somebody else's", async () => {
    const elsewhere = new EventMutationError("You are signed in to another account.", false, undefined, SESSION_USER_CHANGED_CODE, 412);
    store.update(rename("Planning"));
    calls[0]!.reject(elsewhere);
    await settle();
    calls[1]!.reject(elsewhere);
    await settle();
    expect(calls).toHaveLength(2);
    expect(getEvents).not.toHaveBeenCalled();
    expect(failed()).toEqual([]);
    expect(store.getSnapshot().state.ops).toMatchObject([{ state: "unanswered" }]);
  });

  it("keeps waiting when the session has ended", async () => {
    store.update(rename("Planning"));
    calls[0]!.reject(new ApiError("Unauthorized", 401));
    await settle();
    expect(calls).toHaveLength(2);
    expect(failed()).toEqual([]);
    expect(seen()[0]!.title).toBe("Planning");
  });

  it("does not send a change to another server", async () => {
    await losing();
    const actual = getServerOrigin();
    vi.mocked(getServerOrigin).mockReturnValue("https://other.example");
    store.resume();
    await settle();
    vi.mocked(getServerOrigin).mockReturnValue(actual);
    expect(calls).toHaveLength(2);
  });

  it("does not send a change whose session ended while it was being checked", async () => {
    vi.mocked(serverChecksUser).mockReturnValue(false);
    vi.mocked(checkSessionOwner).mockResolvedValue(true);
    store.update(rename("Planning"));
    stopEventStore(client);
    await settle();
    expect(calls).toHaveLength(0);
  });

  it("tells the next account how many were not saved, and not what they were", () => {
    store.update(rename("Planning"));
    store.update(rename("Retro"));
    const next = getEventStore(client, "someone-else");
    const { message } = next.getSnapshot().news!;
    expect(message).toBe("You are signed in to another account. 2 changes may not have been saved.");
    next.told();
    expect(next.getSnapshot().news).toBeUndefined();
    expect(stopEventStore(client)).toBe(0);
  });

  it("carries the count on when nobody has seen it", () => {
    store.update(rename("Planning"));
    getEventStore(client, "someone-else");
    expect(stopEventStore(client)).toBe(1);
  });

  it("ends a write that waits for the changes before it", async () => {
    store.update(rename("Planning"));
    const next = expect(store.settled("event", 1)).rejects.toThrow("The session ended before this change was sent.");
    stopEventStore(client);
    await next;
  });
});

describe("asking again", () => {
  it("does not cut short a pause that the server asked for", async () => {
    vi.useFakeTimers();
    store.update(rename("Planning"));
    calls[0]!.reject(new EventMutationError("Try later.", false, undefined, "event-write-pending", 503, Date.now() + 60_000));
    await vi.advanceTimersByTimeAsync(10);
    comeBack();
    window.dispatchEvent(new window.Event("online"));
    await read([saved]);
    await vi.advanceTimersByTimeAsync(10);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toHaveLength(2);
  });

  it.each([
    ["coming back to the tab", async () => comeBack()],
    ["a read that worked", () => read([saved])],
  ])("starts after %s, once the change has rested", async (_name, sign) => {
    vi.useFakeTimers();
    store.update(rename("Planning"));
    calls[0]!.reject(lost);
    await settle();
    calls[1]!.reject(lost);
    await settle();
    seed();
    await settle();
    expect(calls).toHaveLength(2);
    await sign();
    await vi.advanceTimersByTimeAsync(1_900);
    expect(calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(2_100);
    expect(calls).toHaveLength(3);
  });

  it("rests longer after every lost answer, however often the calendar is read", async () => {
    vi.useFakeTimers();
    await losing();
    const pauses: number[] = [];
    for (let turn = 0; turn < 9; turn += 1) {
      const [since, { length }] = [Date.now(), calls];
      while (calls.length === length) {
        await read([saved]);
        await vi.advanceTimersByTimeAsync(1_000);
      }
      pauses.push((Date.now() - since) / 1_000);
      calls[length]!.reject(lost);
      await settle();
    }
    for (const [turn, shortest] of [2, 4, 8, 16, 32, 64, 128, 150, 150].entries()) {
      expect(pauses[turn]).toBeGreaterThanOrEqual(shortest);
      // The clock of this test goes on by a second.
      expect(pauses[turn]).toBeLessThanOrEqual(2 * shortest + 1);
    }
    expect(new Set(calls.map(({ args }) => (args[2] as { key: string }).key)).size).toBe(1);
  });

  it.each([
    ["was lost and is back", true, 5],
    ["only says that it is there", false, 4],
  ])("ends a long pause within 2 s only when the network %s", async (_name, wasLost, sent) => {
    vi.useFakeTimers();
    await losing();
    for (let turn = 2; turn < 4; turn += 1) {
      await read([saved]);
      await vi.advanceTimersByTimeAsync(20_000);
      calls[turn]!.reject(lost);
      await settle();
    }
    // The third pause is 8 s at least.
    if (wasLost) window.dispatchEvent(new window.Event("offline"));
    window.dispatchEvent(new window.Event("online"));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(calls).toHaveLength(sent);
  });

  it("waits for as long as the server asks when it does not say whose session it is", async () => {
    vi.useFakeTimers();
    vi.mocked(serverChecksUser).mockReturnValue(false);
    vi.mocked(checkSessionOwner).mockRejectedValue(new ApiError("Try later.", 429, undefined, undefined, undefined, Date.now() + 60_000));
    store.update(rename("Planning"));
    await settle();
    expect(checkSessionOwner).toHaveBeenCalledOnce();
    vi.mocked(checkSessionOwner).mockResolvedValue(true);
    await read([saved]);
    await vi.advanceTimersByTimeAsync(59_000);
    expect([vi.mocked(checkSessionOwner).mock.calls.length, calls.length]).toEqual([1, 0]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(calls).toHaveLength(1);
  });

  it("starts the pauses anew when the person asks", async () => {
    vi.useFakeTimers();
    await losing();
    for (let turn = 2; turn < 6; turn += 1) {
      store.resume();
      await settle();
      expect(calls).toHaveLength(turn + 1);
      calls[turn]!.reject(lost);
      await settle();
    }
    await read([saved]);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(calls).toHaveLength(7);
  });

  it("goes on at once when another change was saved", async () => {
    vi.useFakeTimers();
    const other = { ...saved, id: "other", title: "Review" } as Event;
    seed([saved, other]);
    await losing();
    await read([saved, other]);
    expect(calls).toHaveLength(2);
    store.update(editedEvent(other, { ...other, title: "Retro" }));
    calls[2]!.resolve({ ...other, revision: 2, title: "Retro" });
    await settle();
    expect(calls).toHaveLength(4);
    expect(calls[3]!.args[2]).toEqual(calls[0]!.args[2]);
  });

  it("gives one key one body, whatever was read meanwhile", async () => {
    store.update(rename("Planning"));
    seed([{ ...saved, revision: 2, title: "Planning" }]);
    calls[0]!.reject(lost);
    await settle();
    expect(calls[1]!.args).toEqual(calls[0]!.args);
  });

  it("keeps a later write waiting for an answer that did not come", async () => {
    store.update(rename("Planning"));
    calls[0]!.reject(lost);
    await settle();
    calls[1]!.reject(lost);
    await settle();
    await expect(store.settled("event", 1)).rejects.toThrow("An earlier change to this event is still waiting for the server.");
  });

  it("takes a change that was saved without a copy as not answered yet", async () => {
    store.update(rename("Planning"));
    calls[0]!.reject(new EventMutationError("Google did not confirm the change.", true, undefined, "provider", 409));
    await settle();
    expect(failed()).toEqual([]);
    expect(calls[1]!.args[2]).toEqual(calls[0]!.args[2]);
  });

  it("ends when the change was saved and the event is no longer there for this person", async () => {
    store.update(rename("Planning"));
    calls[0]!.reject(lost);
    await settle();
    calls[1]!.reject(new EventMutationError("Saved, but gone.", true, undefined, "event-mutation-no-longer-active", 409));
    await settle();
    expect(calls).toHaveLength(2);
    expect([seen(), failed()]).toEqual([[], []]);
    expect(store.getSnapshot().news!.message).toBe("Saved, but gone.");
  });
});

/** A server without write replay refuses the repeat of a change it saved. */
describe("a repeat that an older server refuses", () => {
  const answerWith = (events: Event[]) => vi.mocked(getEvents).mockReset().mockResolvedValue({ deletedIds: [], events, serverTime: "now" } as never);
  async function refuseRepeat() {
    calls[0]!.reject(lost);
    await settle();
    calls[1]!.reject(notAllowed);
    await settle();
  }

  it("is saved when the event has the change", async () => {
    answerWith([{ ...saved, revision: 2, title: "Planning" }]);
    store.update(rename("Planning"));
    await refuseRepeat();
    expect(failed()).toEqual([]);
    expect(seen()[0]).toMatchObject({ revision: 2, title: "Planning" });
    expect(store.getSnapshot().state.ops.filter((op) => op.state !== "accepted")).toEqual([]);
  });

  it("is saved when the server calls the first attempt a duplicate", async () => {
    answerWith([{ ...saved, revision: 2, title: "Planning" }]);
    store.update(rename("Planning"));
    calls[0]!.reject(new EventMutationError("Duplicate.", false, undefined, "event-mutation-duplicate", 409));
    await settle();
    expect(failed()).toEqual([]);
    expect(seen()[0]).toMatchObject({ revision: 2, title: "Planning" });
  });

  it.each([["still is as it was", [saved]], ["cannot be read any more", []]])("is refused when the event %s", async (_name, events) => {
    answerWith(events);
    store.update(rename("Planning"));
    await refuseRepeat();
    expect(failed()).toMatchObject([{ op: { patch: { title: "Planning" }, state: "refused" } }]);
  });

  it("stays open when the event cannot be read", async () => {
    store.update(rename("Planning"));
    await refuseRepeat();
    expect(failed()).toEqual([]);
    expect(seen()[0]!.title).toBe("Planning");
  });

  it("waits for as long as the server asks when it does not answer that read", async () => {
    vi.useFakeTimers();
    vi.mocked(getEvents).mockReset().mockRejectedValue(new ApiError("Try later.", 503, undefined, undefined, undefined, Date.now() + 60_000));
    store.update(rename("Planning"));
    await refuseRepeat();
    await read([saved]);
    await vi.advanceTimersByTimeAsync(59_000);
    expect(calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(calls).toHaveLength(3);
  });

  it("is a delete that worked when the event is no longer there", async () => {
    answerWith([]);
    store.remove(saved);
    await refuseRepeat();
    expect(failed()).toEqual([]);
    expect(seen()).toEqual([]);
    expect(store.getSnapshot().news).toBeUndefined();
  });

  it("does not read when the first attempt is refused", async () => {
    store.update(rename("Planning"));
    calls[0]!.reject(notAllowed);
    await settle();
    expect(getEvents).not.toHaveBeenCalled();
    expect(failed()).toHaveLength(1);
  });
});

describe("a delete that covered unsent edits", () => {
  beforeEach(async () => {
    const changed = store.update(rename("Planning"))!;
    store.remove(store.update(editedEvent(changed, { ...changed, location: "Room 2" }))!);
  });

  it("brings the event back with them when refused, and sends them", async () => {
    calls[0]!.resolve({ ...saved, revision: 2, title: "Planning" });
    await settle();
    expect(calls).toHaveLength(2);
    calls[1]!.reject(notAllowed);
    await settle();
    expect(seen()[0]).toMatchObject({ location: "Room 2", title: "Planning" });
    expect(calls[2]!.args[0]).toMatchObject({ contentPatch: { location: "Room 2" }, revision: 2 });
  });

  it("says that they went with the event when someone else deleted it", async () => {
    calls[0]!.resolve({ ...saved, revision: 2, title: "Planning" });
    await settle();
    calls[1]!.reject(new ApiError("Not found", 404));
    await settle();
    expect(seen()).toEqual([]);
    expect(store.getSnapshot().news!.message).toBe("“Planning” is no longer available. Your last changes to it were not saved.");
  });

  it("does not say so when the repeated delete only meets its own success", async () => {
    calls[0]!.resolve({ ...saved, revision: 2, title: "Planning" });
    await settle();
    calls[1]!.reject(lost);
    await settle();
    calls[2]!.reject(new ApiError("Not found", 404));
    await settle();
    expect(seen()).toEqual([]);
    expect(store.getSnapshot().news).toBeUndefined();
  });

  it("says so too when the edit before it found the event deleted", async () => {
    calls[0]!.reject(new ApiError("Not found", 404));
    await settle();
    expect(store.getSnapshot().news!.message).toMatch(/^“Standup” is no longer available\./);
  });
});

it("says nothing when a delete without edits finds the event deleted", async () => {
  store.remove(saved);
  calls[0]!.reject(new ApiError("Not found", 404));
  await settle();
  expect(store.getSnapshot().news).toBeUndefined();
  expect(failed()).toEqual([]);
});

it("shows an event again that was out of reach and is listed by a fresh read", async () => {
  store.remove(saved);
  calls[0]!.reject(new ApiError("Not found", 404));
  await settle();
  seed();
  expect(seen()).toEqual([]);
  await read([saved]);
  expect(seen()).toEqual([saved]);
});

describe("what is shown beside the cache", () => {
  it("lets the server go first without a network", () => {
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    expect(store.update(rename("Planning"))).toBeUndefined();
    online.mockRestore();
    expect(calls).toHaveLength(0);
  });

  it("follows someone else's newer change that a list brought", async () => {
    store.update(rename("Planning"));
    calls[0]!.resolve({ ...saved, revision: 2, title: "Planning" });
    await settle();
    seed([{ ...saved, revision: 5, title: "Retro" }]);
    seed([saved]);
    expect(seen()[0]).toMatchObject({ revision: 5, title: "Retro" });
  });

  it("keeps an edited event that a list does not have, until the change is saved and read", async () => {
    store.update(rename("Planning"));
    await read([]);
    expect(seen()).toMatchObject([{ title: "Planning" }]);
    calls[0]!.resolve({ ...saved, revision: 2, title: "Planning" });
    await settle();
    seed([]);
    expect(seen()).toMatchObject([{ title: "Planning" }]);
    await read([]);
    expect(seen()).toEqual([]);
  });

  it("shows all that the server saved, also what the change did not name", async () => {
    store.update(rename("Planning"));
    calls[0]!.resolve({ ...saved, organizer: "home@example.com", revision: 2, title: "Planning" });
    await settle();
    seed([saved]);
    expect(seen()[0]).toMatchObject({ organizer: "home@example.com", title: "Planning" });
  });

  it("shows all of it also when no list has the event", async () => {
    store.update(rename("Planning"));
    seed([]);
    calls[0]!.resolve({ ...saved, organizer: "home@example.com", revision: 2, title: "Planning" });
    await settle();
    seed([]);
    expect(seen()[0]).toMatchObject({ organizer: "home@example.com", title: "Planning" });
  });

  it("takes a deleted event out of the cache once the server confirms", async () => {
    store.remove(saved);
    calls[0]!.resolve({ calendars: [], id: "event", removed: true, revision: 2 });
    await settle();
    expect(cached()).toEqual([]);
  });

  it("hides the exceptions of a deleted series", () => {
    const series = { ...saved, recurrence: "RRULE:FREQ=DAILY" } as Event;
    seed([series, { ...saved, id: "exception", recurrence: null, seriesID: "event" } as Event]);
    expect(seen()).toHaveLength(2);
    store.remove(series);
    expect(seen()).toEqual([]);
  });

  it("forgets an event once a fresh list has what was saved", async () => {
    store.update(rename("Planning"));
    calls[0]!.resolve({ ...saved, revision: 2, title: "Planning" });
    await settle();
    expect(Object.keys(store.getSnapshot().state.documents)).toEqual(["event"]);
    await read([{ ...saved, revision: 2, title: "Planning" }]);
    expect(store.getSnapshot().state.documents).toEqual({});
    expect(seen()[0]!.title).toBe("Planning");
  });

  it("remembers it while another cached list is older", async () => {
    client.setQueryData([...listKey.slice(0, 3), "another range"], { deletedIds: [], events: [saved], serverTime: "now" });
    store.update(rename("Planning"));
    client.setQueryData([...listKey.slice(0, 3), "another range"], { deletedIds: [], events: [saved], serverTime: "now" });
    calls[0]!.resolve({ ...saved, revision: 2, title: "Planning" });
    await settle();
    client.setQueryData([...listKey.slice(0, 3), "another range"], { deletedIds: [], events: [saved], serverTime: "now" });
    await read([{ ...saved, revision: 2, title: "Planning" }]);
    expect(Object.keys(store.getSnapshot().state.documents)).toEqual(["event"]);
  });
});

describe("a series after a change of all of it", () => {
  const series = { ...saved, recurrence: "RRULE:FREQ=DAILY" } as Event;
  const daily = { ...series, revision: 2, title: "Daily" };
  beforeEach(async () => {
    seed([series]);
    store.scope(series, {
      action: "update", expectedRevision: 1, operationID: "00000000-0000-4000-8000-000000000001", patch: { title: "Daily" }, scope: "series",
    });
    calls[0]!.resolve({ deleted: [], events: [{ id: "event", revision: 2 }] });
    await settle();
    seed([daily]);
  });

  it("goes back to plain writes for a plain edit", () => {
    store.update(rename("Weekly", daily));
    expect(applyEventScope).toHaveBeenCalledTimes(1);
    expect(updateEvent).toHaveBeenCalledTimes(1);
  });

  it("goes back to plain writes for a plain delete", () => {
    store.remove(daily);
    expect(applyEventScope).toHaveBeenCalledTimes(1);
    expect(removeEvent).toHaveBeenCalledTimes(1);
  });
});

describe("a server that refuses this version of the app", () => {
  const outdated = () => store.getSnapshot().outdated;
  const upgrade = new ApiError("Update Musubi.", 426);

  it.each([
    ["saves the change", (call: Call) => call.resolve({ ...rename("Planning"), revision: 2 })],
    ["refuses the person", (call: Call) => call.reject(notAllowed)],
  ])("is remembered until the server %s", async (_name, decide) => {
    store.update(rename("Planning"));
    calls[0]!.reject(upgrade);
    await settle();
    expect(outdated()).toBe(true);
    expect(failed()[0]!.op).toMatchObject({ patch: { title: "Planning" }, state: "refused" });
    store.retry(failed()[0]!);
    expect(outdated()).toBe(true);
    decide(calls[1]!);
    await settle();
    expect(outdated()).toBe(false);
  });

  it("is not forgotten when the connection fails", async () => {
    store.update(rename("Planning"));
    calls[0]!.reject(upgrade);
    await settle();
    store.retry(failed()[0]!);
    calls[1]!.reject(lost);
    await settle();
    expect(outdated()).toBe(true);
  });

  it("is also one whose answer the app cannot read, and not one that was not reached", async () => {
    store.update(rename("Planning"));
    calls[0]!.reject(lost);
    await settle();
    expect(outdated()).toBe(false);
    comeBack();
    calls[1]!.reject(new ApiResponseError());
    await settle();
    expect(outdated()).toBe(true);
    expect(failed()).toEqual([]);
  });

  it("leaves a change that an earlier attempt may have saved to the person, and does not send it again", async () => {
    const told: string[][] = [];
    store.subscribe(() => {
      if (outdated()) told.push(store.unsavedTitles(store.getSnapshot()).map(({ maybeSaved }) => (maybeSaved ? "maybe" : "not saved")));
    });
    vi.mocked(getEvents).mockRejectedValue(upgrade);
    store.update(rename("Planning"));
    calls[0]!.reject(lost);
    await settle();
    calls[1]!.reject(upgrade);
    await settle();
    expect(failed()).toMatchObject([{ maybeSaved: true, op: { attempts: 2, patch: { title: "Planning" }, state: "refused" } }]);
    expect(new Set(told.flat())).toEqual(new Set(["maybe"]));
    comeBack();
    window.dispatchEvent(new window.Event("online"));
    await read([saved]);
    expect(calls).toHaveLength(2);
    expect(store.unsavedCount()).toBe(1);
  });

  it("does not put a series back whose new part may have been saved", async () => {
    const master = { ...saved, recurrence: "RRULE:FREQ=WEEKLY" };
    const part = { ...saved, id: "part", revision: undefined } as EventWriteRequest;
    const split = createSeriesSplit({ master, part, rule: "RRULE:FREQ=WEEKLY\nEXDATE:20260309T090000Z" }, pending);
    vi.mocked(getEvents).mockRejectedValue(upgrade);
    store.createPart(part, split);
    calls[0]!.reject(lost);
    await settle();
    comeBack();
    calls[1]!.reject(upgrade);
    await settle();
    expect(failed()).toMatchObject([{ maybeSaved: true, op: { creates: true, state: "refused" } }]);
    expect(calls).toHaveLength(2);
  });

  it("says that a change is not saved when the event itself tells so", async () => {
    vi.mocked(getEvents).mockResolvedValue({ deletedIds: [], events: [saved], serverTime: "now" });
    store.update(rename("Planning"));
    calls[0]!.reject(lost);
    await settle();
    calls[1]!.reject(upgrade);
    await settle();
    expect(failed()).toMatchObject([{ maybeSaved: false, op: { state: "refused" } }]);
    expect(outdated()).toBe(true);
  });
});

describe("trying a refused change again", () => {
  it("deletes again", async () => {
    store.remove(saved);
    calls[0]!.reject(notAllowed);
    await settle();
    store.retry(failed()[0]!);
    expect(seen()).toEqual([]);
    expect(removeEvent).toHaveBeenCalledTimes(2);
    expect(updateEvent).not.toHaveBeenCalled();
  });

  it("offers the content when the event was deleted meanwhile", async () => {
    store.update(rename("Planning"));
    calls[0]!.reject(notAllowed);
    await settle();
    const [refused] = failed();
    store.update(editedEvent(saved, { ...saved, location: "Room 2" }));
    calls[1]!.reject(new ApiError("Not found", 404));
    await settle();
    store.retry(refused!);
    expect(calls).toHaveLength(2);
    expect(failed().map(({ op }) => [op.state, op.patch])).toEqual([["gone", { title: "Planning" }], ["gone", { location: "Room 2" }]]);
  });
});
