import { z } from "zod";
import type { Event } from "@musubi/types";
import { afterEach, expect, it, vi } from "vitest";
import { connectCaldav, getEvents, importCalendar } from "./resources";

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers(); });

function response() {
	return new Response(
		JSON.stringify({
			deletedIds: [],
			events: [],
			serverTime: "2026-07-01T00:00:00.000Z",
		}),
		{
			headers: { "content-type": "application/json" },
			status: 200,
		},
	);
}

it("requests only the active event range", async () => {
	const fetch = vi.fn(async (input: RequestInfo | URL) => {
		void input;
		return response();
	});
	vi.stubGlobal("fetch", fetch);

	await getEvents({
		start: new Date("2026-07-01T00:00:00.000Z"),
		end: new Date("2026-08-01T00:00:00.000Z"),
	});

	expect(fetch.mock.calls[0]?.[0]).toBe(
		"/api/v1/events?start=2026-07-01T00%3A00%3A00.000Z&end=2026-08-01T00%3A00%3A00.000Z",
	);
});

it("sends a connected account as the calendar import destination", async () => {
	const fetch = vi.fn(async (input: RequestInfo | URL) => {
		void input;
		return new Response(
			JSON.stringify({
				accountId: "google-work",
				color: "#7A8BA3",
				creatorID: "alex",
				id: "imported",
				imported: 1,
				members: [],
				name: "Imported",
				provider: "google",
			}),
			{ headers: { "content-type": "application/json" }, status: 201 },
		);
	});
	vi.stubGlobal("fetch", fetch);

	await importCalendar(
		"BEGIN:VCALENDAR\nEND:VCALENDAR",
		"Imported",
		"#7A8BA3",
		"google",
		"google-work",
	);

	expect(fetch.mock.calls[0]?.[0]).toBe(
		"/api/v1/calendars/import?color=%237A8BA3&name=Imported&provider=google&accountId=google-work",
	);
});

it("keeps the compatibility full event read available", async () => {
	const fetch = vi.fn(async (input: RequestInfo | URL) => {
		void input;
		return response();
	});
	vi.stubGlobal("fetch", fetch);

	await getEvents();

	expect(fetch.mock.calls[0]?.[0]).toBe("/api/v1/events");
});

it("preserves explicit account scope and empty manual refresh scope", async () => {
  const { syncProviderCalendars } = await import("./resources");
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    void input;
    void init;
    return new Response("OK");
  });
  vi.stubGlobal("fetch", fetch);
  await syncProviderCalendars({ provider: "google", accountId: "work" });
  await syncProviderCalendars();
  expect(fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
    { provider: "google", accountId: "work" }, {},
  ]);
});


it("routes the same atomic time draft through home and federated transports", async () => {
  const { EventSchema } = await import("@musubi/types");
  const { editEventTimeDraft, knownEventTimeDraft, resolveEventTimeEdit } = await import("@musubi/calendar");
  const { updateEvent } = await import("./resources");
  const event = EventSchema.parse({ ...resolveEventTimeEdit({ kind: "floating", startLocal: "2026-03-29T09:00:00", endLocal: "2026-03-29T10:00:00" }), id: "00000000-0000-4000-8000-000000000151", revision: 1, title: "Old", color: "red", creatorID: "owner", organizer: "owner", calendars: ["home"], isCanceled: false });
  const edited = editEventTimeDraft(event, { ...event, title: "Together" }, { ...knownEventTimeDraft(event)!, date: "2026-03-30", endDate: "2026-03-30" });
  const fetch = vi.fn<(url: RequestInfo | URL, options?: RequestInit) => Promise<Response>>(async () => new Response(JSON.stringify({ ...edited, revision: 2 }), { status: 200, headers: { "content-type": "application/json" } }));
  vi.stubGlobal("fetch", fetch);
  for (const connection of [undefined, "connection"]) {
    const saved = await updateEvent(edited, connection);
    expect(saved.timeModel).toEqual(edited.timeModel);
    expect(saved).not.toHaveProperty("timeEdit");
  }
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([`/api/v1/events/${event.id}/time`, `/api/v1/federation/s/connection/api/v1/events/${event.id}/time`]);
  for (const [, options] of fetch.mock.calls) {
    expect(options?.method).toBe("PUT");
    expect(JSON.parse(options!.body as string)).toEqual({ expectedRevision: 1, time: edited.timeEdit, patch: { title: "Together" } });
  }
});

it("sends the loaded calendars, and leaves them out for a server that does not know them", async () => {
  const { editedEvent, EventSchema } = await import("@musubi/types");
  const { updateEvent } = await import("./resources");
  const [home, other] = ["00000000-0000-4000-8000-000000000153", "00000000-0000-4000-8000-000000000154"];
  const event = EventSchema.parse({ calendars: [home, other], color: "red", creatorID: "owner", end: new Date(), id: "00000000-0000-4000-8000-000000000151", isAllDay: false, isCanceled: false, organizer: "owner", revision: 1, start: new Date(), title: "Old" });
  const edited = editedEvent(event, { ...event, calendars: [home] });
  const json = (body: object, status: number) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" }, status });
  const fetch = vi.fn<(url: RequestInfo | URL, options?: RequestInit) => Promise<Response>>()
    .mockResolvedValueOnce(json({ error: "Request contains invalid data." }, 400))
    .mockResolvedValueOnce(json({ ...event, calendars: [home], revision: 2 }, 200));
  vi.stubGlobal("fetch", fetch);
  expect((await updateEvent(edited, undefined, { key: "attempt", userId: "user" })).calendars).toEqual([home]);
  const [first, second] = fetch.mock.calls.map(([, options]) => JSON.parse(options!.body as string));
  expect(first).toEqual({ ...second, knownCalendars: [home, other] });
  expect(second).toEqual({ expectedRevision: 1, id: event.id, patch: { calendars: [home] } });
});

it("sends each kind of event change with its key and the user it was made for", async () => {
  const { applyEventScope, removeEvent, updateEvent } = await import("./resources");
  const event = { calendars: ["home"], color: "red", end: new Date(), id: "00000000-0000-4000-8000-000000000151", revision: 1, start: new Date(), title: "Old" } as unknown as Event;
  const fetch = vi.fn<(url: RequestInfo | URL, options?: RequestInit) => Promise<Response>>(async () => new Response("{}", { status: 500 }));
  vi.stubGlobal("fetch", fetch);
  const attempt = { key: "attempt", userId: "user" };
  const scope = { action: "delete" as const, expectedRevision: 1, operationID: "00000000-0000-4000-8000-000000000152", scope: "series" as const };
  await Promise.allSettled([updateEvent(event, undefined, attempt), removeEvent(event, undefined, attempt), applyEventScope(event, scope, undefined, attempt), removeEvent(event)]);
  const sent = fetch.mock.calls.map(([, options]) => new Headers(options?.headers));
  expect(sent.map((headers) => headers.get("idempotency-key"))).toEqual(["attempt", "attempt", "attempt", null]);
  expect(sent.map((headers) => headers.get("x-musubi-expected-user"))).toEqual(["user", "user", "user", null]);
});

it("posts one scope intent through home and federation routes", async () => {
  const { applyEventScope } = await import("./resources");
  const event = { id: "00000000-0000-4000-8000-000000000151" } as Event;
  const request = { operationID: "00000000-0000-4000-8000-000000000152", expectedRevision: 3, action: "delete" as const, scope: "series" as const };
  const receipt = { operationID: request.operationID, changed: true, events: [], deleted: [{ id: event.id, revision: 4 }], localCommitted: true, replayed: false };
  const fetch = vi.fn(async () => new Response(JSON.stringify(receipt), { status: 200, headers: { "content-type": "application/json" } }));
  vi.stubGlobal("fetch", fetch);
  await applyEventScope(event, request);
  await applyEventScope(event, request, "connection");
  expect(fetch.mock.calls).toHaveLength(2);
  for (const call of fetch.mock.calls as unknown as [string, RequestInit][]) expect(JSON.parse(call[1].body as string)).toEqual(request);
  expect(fetch).toHaveBeenNthCalledWith(1, `/api/v1/events/${event.id}/scope`, expect.objectContaining({ method: "POST", body: expect.any(String) }));
  expect(fetch).toHaveBeenNthCalledWith(2, `/api/v1/federation/s/connection/api/v1/events/${event.id}/scope`, expect.objectContaining({ method: "POST", body: expect.any(String) }));
});


it("allows CalDAV discovery and initial import to outlast an ordinary request", async () => {
  vi.useFakeTimers();
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException("signal timed out", "TimeoutError")), ms);
    return controller.signal;
  });
  vi.stubGlobal("fetch", vi.fn((_input, init: RequestInit) => new Promise<Response>((resolve, reject) => {
    const timer = setTimeout(() => resolve(new Response("null", { status: 200 })), 15_000);
    init.signal?.addEventListener("abort", () => { clearTimeout(timer); reject(init.signal!.reason); }, { once: true });
  })));
  const outcome = connectCaldav({ serverUrl: "https://caldav.example.test", username: "fixture", password: "fixture" }).then(() => "connected", () => "timed-out");
  await vi.advanceTimersByTimeAsync(15_000);
  expect(await outcome).toBe("connected");
});

it("tells a connected CalDAV account with unread calendars from a failed connect", async () => {
  const input = { serverUrl: "https://caldav.example.test", username: "fixture", password: "fixture" };
  const answer = (body: unknown, status = 400) =>
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })));
  const connectedAccount = { id: "account-1", readCalendars: 2, unreadCalendars: [{ name: "Work", code: "failed", reason: "Musubi could not read it." }] };

  answer({ error: "Credentials were accepted, but the initial calendar sync failed.", connectedAccount, requestId: "r1" });
  await expect(connectCaldav(input)).resolves.toEqual({ connectedAccount });

  // Wrong credentials, and the same failure from an older server, stay errors.
  answer({ error: "Could not connect to CalDAV server — check URL and credentials.", requestId: "r2" });
  await expect(connectCaldav(input)).rejects.toMatchObject({ message: "Could not connect to CalDAV server — check URL and credentials.", status: 400 });
  answer({ error: "Credentials were accepted, but the initial calendar sync failed. HTTP 500", requestId: "r3" });
  await expect(connectCaldav(input)).rejects.toMatchObject({ message: "Credentials were accepted, but the initial calendar sync failed. HTTP 500" });
  answer({ error: "Broken", connectedAccount: { id: "account-1", readCalendars: 1, unreadCalendars: [] } });
  await expect(connectCaldav(input)).rejects.toMatchObject({ message: "Broken" });

  // The request of an older web, which reads the answer only as an error.
  const { apiRequest } = await import("./http");
  answer({ error: "Credentials were accepted, but the initial calendar sync failed.", connectedAccount, requestId: "r4" });
  await expect(apiRequest("/api/v1/users/connections/caldav", { body: input, method: "POST", responseSchema: z.unknown() }))
    .rejects.toMatchObject({ message: "Credentials were accepted, but the initial calendar sync failed.", status: 400 });

  answer(null, 200);
  await expect(connectCaldav(input)).resolves.toEqual({});
  answer({ status: "pending", retryAt: "2026-07-01T00:00:00.000Z" }, 202);
  await expect(connectCaldav(input)).resolves.toEqual({});
});


it("preserves explicit-time create and refuses a legacy copy on home and federation", async () => {
  const { EventSchema } = await import("@musubi/types");
  const { resolveEventTimeEdit } = await import("@musubi/calendar");
  const { createEvent, forkEvent } = await import("./resources");
  const time = { kind: "zoned" as const, timeZone: "Europe/Prague", startLocal: "2026-10-25T02:15:00.000", endLocal: "2026-10-25T03:15:00.000" };
  const event = EventSchema.parse({ ...resolveEventTimeEdit(time), id: "00000000-0000-4000-8000-000000000018", revision: 3, title: "Fold", color: "red", creatorID: "owner", organizer: "owner", calendars: ["00000000-0000-4000-8000-000000000019"], isCanceled: false });
  const fetch = vi.fn<(url: RequestInfo | URL, options?: RequestInit) => Promise<Response>>(async () => new Response(JSON.stringify(event), { status: 201, headers: { "content-type": "application/json" } }));
  vi.stubGlobal("fetch", fetch);
  for (const connection of [undefined, "connection"]) {
    const prefix = connection ? "/api/v1/federation/s/connection/api/v1" : "/api/v1";
    const created = await createEvent({ ...event, timeEdit: time }, connection);
    const [url, options] = fetch.mock.calls.at(-1)!;
    expect(url).toBe(`${prefix}/events/time`);
    expect(JSON.parse(options!.body as string)).toMatchObject({ time, event: { id: event.id, calendars: event.calendars } });
    expect(JSON.parse(options!.body as string).event).not.toHaveProperty("start");
    expect(created.timeModel).toEqual(event.timeModel);
    const count = fetch.mock.calls.length;
    expect(() => createEvent(event, connection)).toThrow(/time-model-aware copy/);
    expect(fetch).toHaveBeenCalledTimes(count);
    await forkEvent(event.id, event.revision!, event.calendars[0], connection);
    const [forkUrl, forkOptions] = fetch.mock.calls.at(-1)!;
    expect(forkUrl).toBe(`${prefix}/events/${event.id}/fork`);
    expect(JSON.parse(forkOptions!.body as string)).toEqual({ calendarID: event.calendars[0], expectedRevision: 3 });
  }
});
