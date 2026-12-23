import { EventMutationError, type Event, type EventWriteRequest } from "@musubi/types";
import { describe, expect, it, vi } from "vitest";
import { ApiError } from "~/api/http";
import { fixtureEvents } from "./fixtures";
import { createSeriesSplit, refusedPart } from "./series-split";

const whole = "RRULE:FREQ=WEEKLY";
const rule = "RRULE:FREQ=WEEKLY\nEXDATE:20260713T090000Z";
const master: Event = { ...fixtureEvents[0]!, id: "series", recurrence: whole, revision: 4, timeModel: null };
const part = { ...master, id: "part", recurrence: null, revision: undefined, title: "Moved" } as EventWriteRequest;
const lost = new TypeError("Failed to fetch");
const refused = new ApiError("You can no longer edit this calendar.", 403);

/** A server with one series. Each entry says what goes wrong with one request. */
function server(...troubles: ("answer lost" | "request lost" | Error | undefined)[]) {
  const held = { event: master };
  const seen = new Map<string, Event>();
  const send = vi.fn(async (write: EventWriteRequest, key: string) => {
    const trouble = troubles.shift();
    if (trouble === "request lost") throw lost;
    if (trouble instanceof Error) throw trouble;
    if (!seen.has(key)) {
      if (write.revision !== held.event.revision) throw new EventMutationError("Changed elsewhere.", false, held.event, "stale", 409);
      held.event = { ...held.event, ...write.contentPatch, revision: held.event.revision! + 1 };
      seen.set(key, held.event);
    }
    if (trouble === "answer lost") throw lost;
    return seen.get(key)!;
  });
  return { held, keys: () => send.mock.calls.map(([, key]) => key), send, split: createSeriesSplit({ master, part, rule }, send) };
}

describe("taking a part out of a series", () => {
  it("sends the cut with the part it makes room for, once", async () => {
    const { held, send, split } = server();
    await split.cut();
    await split.cut();
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]![0]).toMatchObject({ contentPatch: { recurrence: rule }, revision: 4, scopeEdit: { creates: [{ id: "part" }] } });
    expect(held.event.recurrence).toBe(rule);
    expect(split.master.revision).toBe(5);
  });

  it.each(["answer lost", "request lost"] as const)("repeats the same request after the %s", async (trouble) => {
    const { held, keys, send, split } = server(trouble);
    await expect(split.cut()).rejects.toBe(lost);
    await split.cut();
    expect(keys()[1]).toBe(keys()[0]);
    expect(send.mock.calls[1]![0]).toEqual(send.mock.calls[0]![0]);
    expect(held.event).toMatchObject({ recurrence: rule, revision: 5 });
  });

  it("goes on top of what someone else wrote meanwhile, but not over another rule", async () => {
    const { held, split } = server();
    held.event = { ...master, location: "Studio B", revision: 6 };
    await split.cut();
    expect(held.event).toMatchObject({ location: "Studio B", recurrence: rule, revision: 7 });
    const other = server();
    other.held.event = { ...master, recurrence: "RRULE:FREQ=DAILY", revision: 6 };
    await expect(other.split.cut()).rejects.toThrow("Changed elsewhere.");
    expect(other.held.event.recurrence).toBe("RRULE:FREQ=DAILY");
  });

  it("counts as made when only its delivery to a provider is not confirmed", async () => {
    const saved = { ...master, recurrence: rule, revision: 5 };
    const { split } = server(new EventMutationError("Google did not confirm the change.", true, saved, "provider", 502));
    await split.cut();
    expect(split.master).toEqual(saved);
  });
});

describe("a part that was refused", () => {
  it("goes back into the series, which then can be cut again", async () => {
    const { held, split } = server();
    await split.cut();
    await expect(refusedPart(split, "No.")).resolves.toBe("No. The series is as it was.");
    expect(held.event).toMatchObject({ recurrence: whole, revision: 6 });
    await split.cut();
    expect(held.event).toMatchObject({ recurrence: rule, revision: 7 });
  });

  it("says nothing of the series when it was never cut", async () => {
    const { held, send, split } = server(refused);
    await expect(split.cut()).rejects.toBe(refused);
    await expect(refusedPart(split, "No.")).resolves.toBe("No.");
    expect(send).toHaveBeenCalledOnce();
    expect(held.event).toBe(master);
  });

  it("goes back also when the cut was made without an answer and is then refused", async () => {
    const { held, split } = server("answer lost", refused);
    await expect(split.cut()).rejects.toBe(lost);
    await expect(split.cut()).rejects.toBe(refused);
    expect(held.event.recurrence).toBe(rule);
    await expect(refusedPart(split, "No.")).resolves.toBe("No. The series is as it was.");
    expect(held.event.recurrence).toBe(whole);
  });

  it.each(["answer lost", "request lost"] as const)("is put back by the repeat after the %s", async (trouble) => {
    const { held, keys, split } = server(undefined, trouble);
    await split.cut();
    await expect(refusedPart(split, "No.")).rejects.toBe(lost);
    await expect(refusedPart(split, "No.")).resolves.toBe("No. The series is as it was.");
    expect(keys()[2]).toBe(keys()[1]);
    expect(held.event).toMatchObject({ recurrence: whole, revision: 6 });
  });

  it("stays refused until its return is finished, and can then be cut out again", async () => {
    const { held, send, split } = server(undefined, "request lost");
    await split.cut();
    await expect(refusedPart(split, "No.")).rejects.toBe(lost);
    await expect(split.cut()).rejects.toThrow("No.");
    expect(send).toHaveBeenCalledTimes(2);
    await expect(refusedPart(split, "No.")).resolves.toBe("No. The series is as it was.");
    await split.cut();
    expect(held.event).toMatchObject({ recurrence: rule, revision: 7 });
  });

  it("says so when the series could not be put back", async () => {
    const { held, split } = server(undefined, refused);
    await split.cut();
    await expect(refusedPart(split, "No.")).resolves.toBe("No. The series no longer has it and could not be put back.");
    expect(held.event.recurrence).toBe(rule);
  });
});
