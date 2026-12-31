import { editedEvent, type Event, type EventTimeModel } from "@musubi/types";
import { describe, expect, it } from "vitest";
import { eventDocument, eventWrite, movedEvent, shownPatch, withFields } from "@musubi/calendar/event-fields";

const legacy = {
  calendars: ["home"], color: "#336699", description: null, end: new Date("2026-03-02T10:00:00Z"), id: "event",
  isAllDay: false, location: "Room 1", originCalendarID: "home", recurrence: null, revision: 4,
  start: new Date("2026-03-02T09:00:00Z"), title: "Standup", url: null,
} as unknown as Event;
const timed = (timeModel: EventTimeModel, start: string, end: string, isAllDay = false): Event =>
  ({ ...legacy, end: new Date(end), isAllDay, start: new Date(start), timeModel });
const at = (value: string) => new Date(value);

describe("a dragged event with a civil time", () => {
  it("keeps its own zone, not the viewer's", () => {
    const event = timed(
      { endLocal: "2026-03-02T04:00:00.000", kind: "zoned", startLocal: "2026-03-02T03:00:00.000", timeZone: "America/Chicago" },
      "2026-03-02T09:00:00Z", "2026-03-02T10:00:00Z",
    );
    const moved = movedEvent(event, at("2026-03-10T09:00:00Z"), at("2026-03-10T10:00:00Z"), "Europe/Prague");
    // Chicago changed its clocks on 8 March.
    expect(moved.timeEdit).toEqual({ endLocal: "2026-03-10T05:00:00.000", kind: "zoned", startLocal: "2026-03-10T04:00:00.000", timeZone: "America/Chicago" });
    expect(moved.start).toEqual(at("2026-03-10T09:00:00Z"));
  });

  it("moves a floating event on the viewer's clock", () => {
    const event = timed({ endLocal: "2026-03-02T10:00:00.000", kind: "floating", startLocal: "2026-03-02T09:00:00.000" }, "2026-03-02T09:00:00Z", "2026-03-02T10:00:00Z");
    const moved = movedEvent(event, at("2026-03-03T10:30:00Z"), at("2026-03-03T11:30:00Z"), "Europe/Prague");
    expect(moved.timeEdit).toEqual({ endLocal: "2026-03-03T12:30:00.000", kind: "floating", startLocal: "2026-03-03T11:30:00.000" });
  });

  it("moves an all-day event by whole days across a clock change", () => {
    const event = timed({ kind: "all-day" } as EventTimeModel, "2026-03-28T00:00:00Z", "2026-03-29T00:00:00Z", true);
    const moved = movedEvent(event, at("2026-03-29T23:00:00Z"), at("2026-03-30T23:00:00Z"), "Europe/Prague");
    expect(moved.timeEdit).toEqual({ endDate: "2026-03-31", kind: "all-day", startDate: "2026-03-30" });
  });

  it("becomes an all-day event and takes the viewer's zone when it goes back to the hours", () => {
    const event = timed(
      { endLocal: "2026-03-02T04:00:00.000", kind: "zoned", startLocal: "2026-03-02T03:00:00.000", timeZone: "America/Chicago" },
      "2026-03-02T09:00:00Z", "2026-03-02T10:00:00Z",
    );
    const day = movedEvent(event, at("2026-03-05T00:00:00Z"), at("2026-03-06T00:00:00Z"), "Europe/Prague", true);
    expect(day.timeEdit).toEqual({ endDate: "2026-03-06", kind: "all-day", startDate: "2026-03-05" });
    expect(day.isAllDay).toBe(true);
    const back = movedEvent(day, at("2026-03-05T08:00:00Z"), at("2026-03-05T09:00:00Z"), "Europe/Prague", false);
    expect(back.timeEdit).toEqual({ endLocal: "2026-03-05T10:00:00.000", kind: "zoned", startLocal: "2026-03-05T09:00:00.000", timeZone: "Europe/Prague" });
    expect(back.isAllDay).toBe(false);
  });

  it("refuses the second pass of a repeated hour instead of saving the first", () => {
    const event = timed(
      { endLocal: "2026-10-24T03:00:00.000", kind: "zoned", startLocal: "2026-10-24T02:30:00.000", timeZone: "Europe/Prague" },
      "2026-10-24T00:30:00Z", "2026-10-24T01:00:00Z",
    );
    expect(() => movedEvent(event, at("2026-10-25T01:30:00Z"), at("2026-10-25T02:00:00Z"), "Europe/Prague")).toThrow(/occurs twice/);
  });
});

describe("what an edit shows at once", () => {
  it("is only what differs, with an emptied field kept as empty", () => {
    expect(shownPatch(legacy, editedEvent(legacy, { ...legacy, location: null as never }))).toEqual({ location: null });
  });

  it("is nothing for an exception of a series", () => {
    const exception = { ...legacy, seriesID: "series" } as Event;
    expect(shownPatch(exception, editedEvent(exception, { ...exception, title: "Other" }))).toBeUndefined();
  });

  it("is the same event again when read back", () => {
    const later = { ...legacy, end: at("2026-03-02T12:00:00Z"), start: at("2026-03-02T11:00:00Z"), title: "Later" };
    const patch = shownPatch(legacy, editedEvent(legacy, later))!;
    expect(Object.keys(patch).sort()).toEqual(["time", "title"]);
    expect(withFields(legacy, patch)).toMatchObject({ end: later.end, start: later.start, title: "Later" });
  });
});

it("writes only the person's change on the revision it goes on top of", () => {
  const { fields } = eventDocument(legacy, 4);
  const write = eventWrite({ ...legacy, location: "Room 2" }, { title: fields!.title! }, { title: "Planning" }, 7);
  expect(write).toMatchObject({ contentPatch: { title: "Planning" }, location: "Room 2", revision: 7 });
  expect(Object.keys(write.contentPatch!)).toEqual(["title"]);
});
