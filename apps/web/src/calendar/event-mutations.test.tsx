import type { ReactNode } from "react";
import { act, renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { EventMutationError, type Event, type EventWriteRequest } from "@musubi/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getServerOrigin, queryKeys } from "~/api/query-keys";
import { createEvent, getEvents, linkEvent, updateEvent } from "~/api/resources";
import { ApiError } from "~/api/http";
import { SplitUnconfirmedError, useEventMutations } from "./event-mutations";
import { getEventStore, stopEventStore } from "./event-store";

const federated = vi.hoisted((): unknown[] => []);
vi.mock("~/api/resources", () => ({
  updateEvent: vi.fn(),
  createEvent: vi.fn(),
  forkEvent: vi.fn(),
  getEvents: vi.fn(),
  linkEvent: vi.fn(),
  removeEvent: vi.fn(),
  setAttendance: vi.fn(),
}));
vi.mock("~/auth/session-owner", () => ({ checkSessionOwner: async () => true, isSessionOwner: () => true }));
vi.mock("./federated-workspace", () => ({
  useFederatedWorkspace: () => ({ data: { calendars: federated } }),
}));

const event = {
  id: "event",
  revision: 1,
  title: "Frozen draft",
  calendars: ["home"],
  originCalendarID: "home",
} as Event;

describe("event mutation receipt ordering", () => {
  for (const removal of ["tombstone", "access-loss"] as const) {
    for (const outcome of [
      "success",
      "current-error",
      "fallback-error",
    ] as const) {
      it(`does not resurrect ${removal} after delayed ${outcome}`, async () => {
        const client = new QueryClient({
          defaultOptions: {
            queries: { retry: false },
            mutations: { retry: false },
          },
        });
        const key = ["events", getServerOrigin(), "user", "range"];
        client.setQueryData(key, {
          events: [event],
          deletedIds: [],
          serverTime: "before",
        });
        let resolve!: (event: Event) => void;
        let reject!: (error: Error) => void;
        vi.mocked(updateEvent).mockImplementation(
          () =>
            new Promise((done, fail) => {
              resolve = done;
              reject = fail;
            }),
        );
        const wrapper = ({ children }: { children: ReactNode }) => (
          <QueryClientProvider client={client}>{children}</QueryClientProvider>
        );
        const { result } = renderHook(() => useEventMutations("user"), {
          wrapper,
        });
        let pending!: Promise<unknown>;
        await act(async () => {
          pending = result.current.updateEvent(event);
        });
        client.setQueryData(key, {
          events: [],
          deletedIds: removal === "tombstone" ? [event.id] : [],
          serverTime: "newer",
        });
        await act(async () => {
          if (outcome === "success") {
            resolve({ ...event, revision: 2 });
            await pending;
          } else {
            reject(
              new EventMutationError(
                "Saved locally",
                true,
                outcome === "current-error"
                  ? { ...event, revision: 2 }
                  : undefined,
              ),
            );
            await expect(pending).rejects.toThrow("Saved locally");
          }
        });
        expect(client.getQueryData(key)).toMatchObject({
          events: [],
          serverTime: "newer",
        });
        expect(event).toMatchObject({ revision: 1, title: "Frozen draft" });
        // Subsequent authoritative refresh/revival remains possible.
        client.setQueryData(key, {
          events: [{ ...event, revision: 4 }],
          deletedIds: [],
        });
        expect(client.getQueryData(key)).toMatchObject({
          events: [{ revision: 4 }],
        });
        client.clear();
      });
    }
  }
});

for (const outcome of ["success", "current-error"] as const) {
  for (const removal of ["tombstone", "access-loss"] as const) {
    it(`keeps newly fetched date/view query absent on old ${outcome} (${removal}) while updating unchanged Q1`, async () => {
      const client = new QueryClient({
        defaultOptions: {
          queries: { retry: false },
          mutations: { retry: false },
        },
      });
      const key = (date: string, view: string) =>
        queryKeys.eventRange({
          calendarIds: ["@all"],
          start: new Date(date),
          end: new Date("2026-10-01"),
          filterFingerprint: view,
          serverOrigin: getServerOrigin(),
          userId: "user",
        });
      const q1 = key("2026-09-01", "month");
      const q2 = key("2026-09-15", "week");
      client.setQueryData(q1, {
        events: [event],
        deletedIds: [],
        serverTime: "before",
      });
      let resolve!: (event: Event) => void;
      let reject!: (error: Error) => void;
      vi.mocked(updateEvent).mockImplementation(
        () =>
          new Promise((done, fail) => {
            resolve = done;
            reject = fail;
          }),
      );
      const wrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      );
      const { result } = renderHook(() => useEventMutations("user"), {
        wrapper,
      });
      let pending!: Promise<unknown>;
      await act(async () => {
        pending = result.current.updateEvent(event);
      });
      const newer = {
        events: [],
        deletedIds: removal === "tombstone" ? [event.id] : [],
        serverTime: "newer",
      };
      await client.fetchQuery({ queryKey: q2, queryFn: async () => newer });
      // No eventual refetch is available to repair even a transient resurrection.
      const observed: unknown[] = [];
      const unsubscribe = client
        .getQueryCache()
        .subscribe(() => observed.push(client.getQueryData(q2)));
      await act(async () => {
        if (outcome === "success") {
          resolve({ ...event, revision: 2 });
          await pending;
        } else {
          reject(
            new EventMutationError("Saved locally", true, {
              ...event,
              revision: 2,
            }),
          );
          await expect(pending).rejects.toThrow("Saved locally");
        }
      });
      expect(client.getQueryData(q2)).toEqual(newer);
      expect(observed.every((value) => value === client.getQueryData(q2))).toBe(
        true,
      );
      expect(client.getQueryData(q1)).toMatchObject({
        events: [{ revision: 2 }],
      });
      unsubscribe();
      client.clear();
    });
  }
}

describe("a new event", () => {
  const entered = {
    ...event,
    end: new Date("2026-07-06T10:00:00Z"),
    revision: undefined,
    start: new Date("2026-07-06T09:00:00Z"),
  } as unknown as Event;

  function open() {
    const client = new QueryClient({
      defaultOptions: { mutations: { retry: false }, queries: { retry: false } },
    });
    client.setQueryData(["events", getServerOrigin(), "user", "range"], {
      deletedIds: [],
      events: [],
      serverTime: "before",
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(() => useEventMutations("user"), { wrapper });
    return { mutations: () => result.current, store: getEventStore(client, "user") };
  }

  it("is shown before the server answers, and is linked with the revision the server gave it", async () => {
    let answer!: (event: Event) => void;
    vi.mocked(createEvent).mockReset().mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    vi.mocked(linkEvent).mockReset().mockResolvedValue({ ...entered, revision: 8 });
    const { mutations, store } = open();
    let created!: Event;
    await act(async () => { created = await mutations().createEvent(entered); });
    expect(created).toMatchObject({ id: event.id, revision: 0 });
    expect(store.overlay([], store.getSnapshot())).toMatchObject([{ id: event.id }]);

    let linked!: Promise<unknown>;
    await act(async () => {
      linked = mutations().linkEvent({ calendarId: "other", eventId: created.id, expectedRevision: created.revision });
    });
    expect(linkEvent).not.toHaveBeenCalled();
    await act(async () => {
      answer({ ...entered, revision: 7 });
      await linked;
    });
    expect(vi.mocked(linkEvent).mock.calls[0]!.slice(0, 3)).toEqual([event.id, 7, "other"]);
  });

  it("in a calendar of another server waits for that server", async () => {
    federated.push({ accountId: "connection", id: "home", provider: "musubi" });
    try {
      let answer!: (event: Event) => void;
      vi.mocked(createEvent).mockReset().mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
      const { mutations, store } = open();
      const done = vi.fn();
      await act(async () => void mutations().createEvent(entered).then(done));
      expect(createEvent).toHaveBeenCalledExactlyOnceWith(entered, "connection");
      expect(store.overlay([], store.getSnapshot())).toEqual([]);
      expect(done).not.toHaveBeenCalled();
      await act(async () => answer({ ...entered, revision: 1 }));
      expect(done).toHaveBeenCalledWith(expect.objectContaining({ revision: 1 }));
    } finally {
      federated.length = 0;
    }
  });
});

describe("a part taken out of a series on another server", () => {
  const whole = "RRULE:FREQ=DAILY;COUNT=2";
  const rule = `${whole}\nEXDATE:20260706T090000Z`;
  const master = { ...event, end: new Date("2026-07-06T10:00:00Z"), recurrence: whole, start: new Date("2026-07-06T09:00:00Z") } as Event;
  const part = { ...master, id: "part", recurrence: null, revision: undefined } as Event;
  let held: Event;
  let split: () => Promise<{ saved: Promise<unknown> }>;

  beforeEach(() => {
    federated.push({ accountId: "connection", id: "home", provider: "musubi" });
    held = master;
    vi.mocked(updateEvent).mockReset().mockImplementation(async (write) => {
      held = { ...held, recurrence: (write as Event).recurrence, revision: held.revision! + 1 };
      return held;
    });
    vi.mocked(createEvent).mockReset();
    const client = new QueryClient({ defaultOptions: { mutations: { retry: false }, queries: { retry: false } } });
    const { result } = renderHook(() => useEventMutations("user"), {
      wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
    });
    split = () => result.current.splitSeries({ master, part, rule });
  });
  afterEach(() => { federated.length = 0; });

  it("is saved when both are", async () => {
    vi.mocked(createEvent).mockResolvedValueOnce({ ...part, revision: 1 });
    await act(async () => {
      const { saved } = await split();
      await expect(saved).resolves.toMatchObject({ master: { recurrence: rule, revision: 2 }, part: { id: "part", revision: 1 } });
    });
  });

  it("goes back into the series when it is refused", async () => {
    vi.mocked(createEvent).mockRejectedValueOnce(new ApiError("You can no longer edit this calendar.", 403));
    await act(async () => expect(split()).rejects.toThrow(/The series is as it was\.$/));
    expect(held).toMatchObject({ recurrence: whole, revision: 3 });
  });

  it("can be finished with the same event after a lost answer", async () => {
    vi.mocked(createEvent).mockRejectedValueOnce(new TypeError("Failed to fetch")).mockResolvedValueOnce({ ...part, revision: 1 });
    await act(async () => {
      const { saved } = await split();
      const error = await saved.catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(SplitUnconfirmedError);
      expect(held.recurrence).toBe(rule);
      await expect((error as SplitUnconfirmedError).again()).resolves.toMatchObject({ part: { id: "part" } });
    });
    expect(updateEvent).toHaveBeenCalledOnce();
    expect(vi.mocked(createEvent).mock.calls.map(([sent]) => sent)).toEqual([part, part]);
  });
});

describe("a part taken out of a series while the calendar can be read", () => {
  const whole = "RRULE:FREQ=DAILY;COUNT=2";
  const rule = `${whole}\nEXDATE:20260706T090000Z`;
  const master = { ...event, end: new Date("2026-07-06T10:00:00Z"), recurrence: whole, start: new Date("2026-07-06T09:00:00Z") } as Event;
  const part = { ...master, id: "part", recurrence: null, revision: undefined } as Event;
  const lost = new TypeError("Failed to fetch");
  const notAllowed = new ApiError("You can no longer edit this calendar.", 403);
  let client: QueryClient;
  let held: Event;
  /** What goes wrong with a write that gives the series this rule. */
  let trouble: (recurrence: string) => unknown;
  let split: () => Promise<unknown>;
  const store = () => getEventStore(client, "user");
  const settle = () => act(async () => { for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve)); });

  beforeEach(() => {
    held = master;
    trouble = () => undefined;
    vi.mocked(updateEvent).mockReset().mockImplementation(async (write) => {
      const { recurrence } = (write as EventWriteRequest).contentPatch!;
      const cause = trouble(recurrence!);
      if (cause) throw cause;
      held = { ...held, recurrence: recurrence!, revision: held.revision! + 1 };
      return held;
    });
    vi.mocked(createEvent).mockReset().mockRejectedValue(notAllowed);
    vi.mocked(getEvents).mockReset().mockImplementation(async () => {
      // An answer takes longer than the change needs to be marked as waiting.
      await new Promise((resolve) => setImmediate(resolve));
      return { deletedIds: [], events: [held], serverTime: "now" };
    });
    client = new QueryClient({ defaultOptions: { mutations: { retry: false }, queries: { retry: false } } });
    const { result } = renderHook(() => {
      useQuery({ queryFn: () => getEvents({} as never), queryKey: ["events", getServerOrigin(), "user", "range"] });
      return useEventMutations("user");
    }, { wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider> });
    split = () => result.current.splitSeries({ master, part, rule });
  });
  afterEach(() => {
    stopEventStore(client);
    vi.useRealTimers();
  });

  /** The key and body of every write that gives the series this rule. */
  const writes = (recurrence: string) => vi.mocked(updateEvent).mock.calls
    .filter(([write]) => (write as EventWriteRequest).contentPatch!.recurrence === recurrence)
    .map(([write, , attempt]) => ({ key: attempt!.key, write }));

  it("repeats only the unanswered return of a refused part, and then waits", async () => {
    await settle();
    trouble = (recurrence) => recurrence === whole && lost;
    await act(async () => void await split());
    await settle();
    const returns = writes(whole);
    // The read that the saved cut asked for may land in between.
    expect(returns.length).toBeLessThanOrEqual(3);
    for (const repeat of returns) expect(repeat).toEqual(returns[0]);
    await settle();
    expect(writes(whole)).toHaveLength(returns.length);

    trouble = () => undefined;
    await act(async () => store().resume());
    await settle();
    expect(writes(whole).at(-1)).toEqual(returns[0]);
    expect(writes(rule)).toHaveLength(1);
    expect(createEvent).toHaveBeenCalledOnce();
    expect(store().failed(store().getSnapshot())[0]!.op.reason).toContain("The series is as it was.");
  });

  it("repeats the return no sooner than the server asks", async () => {
    vi.useFakeTimers({ toFake: ["clearTimeout", "Date", "setTimeout"] });
    await settle();
    const later = new ApiError("Try later.", 503, undefined, undefined, undefined, Date.now() + 60_000);
    trouble = (recurrence) => recurrence === whole && later;
    await act(async () => void await split());
    await settle();
    expect(writes(whole)).toHaveLength(1);
    trouble = () => undefined;
    await act(() => vi.advanceTimersByTimeAsync(59_000));
    expect(writes(whole)).toHaveLength(1);
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    await settle();
    expect(writes(whole)).toHaveLength(2);
    expect(held.recurrence).toBe(whole);
  });

  it("does not cut again when the return was saved without an answer", async () => {
    await settle();
    let answered = false;
    let saved: Event;
    vi.mocked(updateEvent).mockImplementation(async (write) => {
      const { recurrence } = (write as EventWriteRequest).contentPatch!;
      if (recurrence === whole && answered) return saved;
      saved = held = { ...held, recurrence: recurrence!, revision: held.revision! + 1 };
      if (recurrence === rule) return held;
      answered = true;
      throw lost;
    });
    await act(async () => void await split());
    await settle();
    expect(writes(rule)).toHaveLength(1);
    expect(writes(whole)).toHaveLength(2);
    expect(createEvent).toHaveBeenCalledOnce();
    expect(held.recurrence).toBe(whole);
  });

  it("does not repeat an unanswered cut because the calendar was read", async () => {
    await settle();
    trouble = () => lost;
    await act(async () => void await split());
    await settle();
    const cuts = writes(rule);
    expect(cuts).toHaveLength(3);
    for (const repeat of cuts) expect(repeat).toEqual(cuts[0]);
    expect(createEvent).not.toHaveBeenCalled();
  });
});
