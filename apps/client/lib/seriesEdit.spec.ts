import { editedEvent, EventSchema, Event } from "@musubi/types";
import { beforeEach, describe, expect, it, vi } from "vitest";

const SILENT = { minutesBefore: null, allDay: null };

// The seam: both of these reach React Native and Expo, which a node test has no
// business booting. Everything below them is the app's own logic.
const chooseOption = vi.fn();
const reminderRules = vi.fn();
const setEventReminderRule = vi.fn();

vi.mock("@/lib/confirm", () => ({
  chooseOption: (...args: unknown[]) => chooseOption(...args),
}));
vi.mock("@/services/notifications", () => ({
  reminderRules: () => reminderRules(),
  setEventReminderRule: (...args: unknown[]) => setEventReminderRule(...args),
}));

const { applySeriesEdit } = await import("./seriesEdit");

type Options = { label: string; onPress: () => void }[];

/** Answer the scope question with the option carrying this label. */
function answer(label: string) {
  chooseOption.mockImplementation(
    (_title: string, _message: string, options: Options) => {
      options.find((option) => option.label === label)!.onPress();
    },
  );
}

/** Back out of it, the way a tap outside the sheet does. */
function dismiss() {
  chooseOption.mockImplementation(
    (
      _title: string,
      _message: string,
      _options: Options,
      _quiet: boolean,
      onCancel: () => void,
    ) => {
      onCancel();
    },
  );
}

const master = {
  calendars: ["work"],
  end: new Date("2026-07-06T10:00:00Z"),
  id: "standup",
  isAllDay: false,
  recurrence: "FREQ=WEEKLY",
  start: new Date("2026-07-06T09:00:00Z"),
  title: "Standup",
} as unknown as Event;

// On this client an occurrence carries the master's id and its own times.
const occurrence = {
  ...master,
  end: new Date("2026-07-20T10:00:00Z"),
  start: new Date("2026-07-20T09:00:00Z"),
} as Event;

const edited = { ...occurrence, title: "Standup (long)" } as Event;

type EventWrite = (event: Event) => Promise<unknown>;

describe("applySeriesEdit", () => {
  let addEvent: ReturnType<typeof vi.fn<EventWrite>>;
  let updateEvent: ReturnType<typeof vi.fn<EventWrite>>;

  beforeEach(() => {
    vi.clearAllMocks();
    addEvent = vi.fn<EventWrite>(async () => undefined);
    updateEvent = vi.fn<EventWrite>(async () => undefined);
    reminderRules.mockReturnValue({ default: SILENT, calendars: {}, events: {} });
    setEventReminderRule.mockResolvedValue(undefined);
  });

  it("writes a plain event straight through, with no question", async () => {
    const plain = { ...master, recurrence: null } as Event;

    const saved = await applySeriesEdit({
      addEvent,
      edited: { ...plain, title: "Renamed" } as Event,
      master: plain,
      occurrence: plain,
      updateEvent,
    });

    expect(saved).toBe(true);
    expect(chooseOption).not.toHaveBeenCalled();
    expect(updateEvent).toHaveBeenCalledTimes(1);
    expect(addEvent).not.toHaveBeenCalled();
  });

  it("routes a personal CalDAV content edit through the durable scope operation", async () => {
    const plain = EventSchema.parse({ ...master, id: "00000000-0000-4000-8000-000000000991", creatorID: "owner", organizer: "", revision: 1, isCanceled: false, recurrence: null, color: "red", timeModel: { kind: "zoned", timeZone: "UTC", startLocal: "2026-07-06T09:00:00.000", endLocal: "2026-07-06T10:00:00.000" } });
    const changed = { ...plain, title: "Renamed" };
    const applyEventScope = vi.fn().mockResolvedValue(changed);
    const options = { addEvent, updateEvent, provider: "caldav", master: plain, occurrence: plain, edited: changed, applyEventScope };
    expect(await applySeriesEdit(options)).toEqual(changed);
    expect(applyEventScope).toHaveBeenCalledWith(plain, expect.objectContaining({ action: "update", scope: "series", expectedRevision: 1, patch: { title: "Renamed" } }));
    expect(chooseOption).not.toHaveBeenCalled();
    expect(updateEvent).not.toHaveBeenCalled();
    expect(addEvent).not.toHaveBeenCalled();
    await expect(applySeriesEdit({ ...options, edited: { ...changed, start: new Date(plain.start.getTime() + 60000) } })).rejects.toThrow(/civil time intent/);
    expect(applyEventScope).toHaveBeenCalledTimes(1);
    await expect(applySeriesEdit({ ...options, applyEventScope: undefined })).rejects.toThrow(/unavailable/);
    expect(updateEvent).not.toHaveBeenCalled();
  });

  it.each([
    { name: "a plain CalDAV event", provider: "caldav", recurrence: null },
    { name: "a whole series", provider: undefined, recurrence: "RRULE:FREQ=WEEKLY" },
  ])("sets only the reminder of $name when nothing else was changed", async ({ provider, recurrence }) => {
    answer("All events");
    const source = EventSchema.parse({ ...master, id: "00000000-0000-4000-8000-000000000991", creatorID: "owner", organizer: "", revision: 1, isCanceled: false, recurrence, color: "red", timeModel: { kind: "zoned", timeZone: "UTC", startLocal: "2026-07-06T09:00:00.000", endLocal: "2026-07-06T10:00:00.000" } });
    const [applyEventScope, remind] = [vi.fn(), vi.fn(async () => {})];
    expect(await applySeriesEdit({ addEvent, applyEventScope, edited: editedEvent(source, source), master: source, occurrence: source, provider, remind, updateEvent })).toBe(source);
    expect(remind).toHaveBeenCalledExactlyOnceWith(source);
    expect([applyEventScope.mock.calls, updateEvent.mock.calls]).toEqual([[], []]);
  });

  it("detaches one occurrence and leaves the series named as it was", async () => {
    answer("This event");

    await applySeriesEdit({ addEvent, edited, master, occurrence, updateEvent });

    // The series keeps its own title and loses this date.
    const [seriesWrite] = updateEvent.mock.calls[0]! as [Event];
    expect(seriesWrite.title).toBe("Standup");
    expect(seriesWrite.recurrence).toContain("EXDATE:20260720T090000Z");
    // The edit becomes a standalone event with an id of its own.
    const [detached] = addEvent.mock.calls[0]! as [Event];
    expect(detached.title).toBe("Standup (long)");
    expect(detached.recurrence).toBeNull();
    expect(detached.id).not.toBe(master.id);
  });

  it("shifts a whole-series edit rather than moving it onto one date", async () => {
    answer("All events");

    await applySeriesEdit({
      addEvent,
      edited: {
        ...edited,
        end: new Date("2026-07-20T12:00:00Z"),
        start: new Date("2026-07-20T11:00:00Z"),
      } as Event,
      master,
      occurrence,
      updateEvent,
    });

    const [seriesWrite] = updateEvent.mock.calls[0]! as [Event];
    expect(seriesWrite.title).toBe("Standup (long)");
    expect(seriesWrite.start.toISOString()).toBe("2026-07-06T11:00:00.000Z");
    const { scopeEdit, ...update } = JSON.parse(JSON.stringify(seriesWrite));
    expect(scopeEdit).toEqual({ updates: [update], creates: [] });
    expect(addEvent).not.toHaveBeenCalled();
  });

  it("writes nothing when the question is dismissed", async () => {
    dismiss();

    const saved = await applySeriesEdit({
      addEvent,
      edited,
      master,
      occurrence,
      updateEvent,
    });

    // False is what keeps the composer open with the edit still in it.
    expect(saved).toBe(false);
    expect(updateEvent).not.toHaveBeenCalled();
    expect(addEvent).not.toHaveBeenCalled();
  });

  it("carries the series' OVERRIDE onto the event a split creates", async () => {
    answer("This event");
    const override = { minutesBefore: 15, allDay: null };
    reminderRules.mockReturnValue({
      default: SILENT,
      calendars: {},
      events: { [master.id]: override },
    });

    await applySeriesEdit({ addEvent, edited, master, occurrence, updateEvent });

    const [created, options] = addEvent.mock.calls[0]! as unknown as [Event, unknown];
    expect(created.id).not.toBe(master.id);
    expect(options).toEqual({ reminder: override });
  });

  it("writes nothing when the series only inherits its rule", async () => {
    answer("This event");

    await applySeriesEdit({ addEvent, edited, master, occurrence, updateEvent });

    // The split event sits in the same calendars, so it inherits the same rule
    // on its own. An override here would freeze it against later changes.
    expect(addEvent.mock.calls[0]).toEqual([expect.anything(), undefined]);
    expect(setEventReminderRule).not.toHaveBeenCalled();
  });
});

it("commits a known series in one request and reuses the operation ID after a failed response", async () => {
  const { EventSchema } = await import("@musubi/types");
  const { resolveEventTimeEdit } = await import("@musubi/calendar");
  const known = EventSchema.parse({ ...master, id: "00000000-0000-4000-8000-000000000111", revision: 2, creatorID: "owner", organizer: "", color: "red", isCanceled: false, ...resolveEventTimeEdit({ kind: "floating", startLocal: "2026-07-06T09:00:00", endLocal: "2026-07-06T10:00:00" }) });
  const draft = { ...known, title: "Changed" };
  const add = vi.fn(); const update = vi.fn();
  const scope = vi.fn().mockRejectedValueOnce(new Error("Lost response")).mockResolvedValue(draft);
  answer("This event");
  const input = { addEvent: add, updateEvent: update, applyEventScope: scope, master: known, occurrence: known, edited: draft };
  await expect(applySeriesEdit(input)).rejects.toThrow("Lost response");
  await expect(applySeriesEdit({ ...input, edited: { ...draft } })).resolves.toEqual(draft);
  expect(scope).toHaveBeenCalledTimes(2);
  expect(scope.mock.calls[0][1]).toEqual(scope.mock.calls[1][1]);
  expect(add).not.toHaveBeenCalled(); expect(update).not.toHaveBeenCalled();
});

it("sets the chosen reminder on the new scoped definition, after the one of its series", async () => {
  const { EventSchema } = await import("@musubi/types");
  const { resolveEventTimeEdit } = await import("@musubi/calendar");
  const known = EventSchema.parse({ ...master, id: "00000000-0000-4000-8000-000000000171", revision: 2, creatorID: "owner", organizer: "", color: "red", isCanceled: false, ...resolveEventTimeEdit({ kind: "floating", startLocal: "2026-07-06T09:00:00", endLocal: "2026-07-06T10:00:00" }) });
  const created = { ...known, id: "00000000-0000-4000-8000-000000000172", revision: 1 };
  const override = { minutesBefore: 15, allDay: null };
  reminderRules.mockReturnValue({ events: { [known.id]: override } });
  answer("This and following events");
  const remind = vi.fn(async () => { expect(setEventReminderRule).toHaveBeenCalledOnce(); });
  const result = await applySeriesEdit({ remind, addEvent: vi.fn(), updateEvent: vi.fn(), applyEventScope: vi.fn().mockResolvedValue(created), master: known, occurrence: known, edited: { ...known, title: "Future" } });
  expect(result).toEqual(created);
  expect(setEventReminderRule).toHaveBeenCalledWith(created, override);
  expect(remind).toHaveBeenCalledExactlyOnceWith(created);
});
