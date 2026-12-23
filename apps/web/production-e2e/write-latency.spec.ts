import type { Page, Route } from "@playwright/test";
import { expect, test } from "../e2e/external-brand";

const LATENCY_MS = 200;
const SAMPLES = Number(process.env.LATENCY_SAMPLES ?? 20);
const pageID = "11111111-1111-4111-8111-111111111111";
const calendarID = "00000000-0000-4000-8000-000000000601";
const stamp = "2026-07-06T06:00:00.000Z";

type FixtureEvent = ReturnType<typeof event>;
type Look = { busy: boolean; key: string };
type Frame = { at: number; look: Look | null };
type Sample = { free: number; reversals: number; seen: number };

function event(id: string, day: number, hour: number) {
  const at = (h: number) => `2026-07-${String(day).padStart(2, "0")}T${String(h).padStart(2, "0")}:00:00.000Z`;
  return { id, title: id, start: at(hour), end: at(hour + 1), revision: 1, calendars: [calendarID], originCalendarID: calendarID, creatorID: "latency-user", color: "#b3492f", isAllDay: false, isCanceled: false, hasAttendees: false, organizer: "latency@example.invalid", recurrence: null };
}

/** A stateful server in which every API answer takes LATENCY_MS. */
async function slowServer(page: Page, initial: FixtureEvent[]) {
  const events = new Map(initial.map(item => [item.id, item]));
  const answer = async (route: Route, body: unknown, status = 200) => {
    await new Promise(resolve => setTimeout(resolve, LATENCY_MS));
    await route.fulfill({ body: JSON.stringify(body), contentType: "application/json", status });
  };
  const settings = { dateFormat: "dmy", defaultCalendarView: "week", notificationsOnByDefault: false, onboarded: true, theme: "light", timeFormat: "24h", weekStartsOn: "monday" };
  const fixed: [string, unknown][] = [
    ["**/api/auth/get-session", { session: { id: "latency-session", userId: "latency-user", createdAt: stamp, updatedAt: stamp, expiresAt: "2030-01-01T00:00:00Z", token: "fixture" }, user: { id: "latency-user", name: "Latency", email: "latency@example.invalid", emailVerified: true, createdAt: stamp, updatedAt: stamp, image: null } }],
    ["**/api/v1/calendars", [{ id: calendarID, name: "Personal", color: "#b3492f", creatorID: "latency-user", members: [], role: "owner", isDefault: true }]],
    ["**/api/v1/pages", [{ id: pageID, name: "My calendar", position: 0, revision: 1, isDefault: true, createdAt: stamp, updatedAt: stamp, config: { schemaVersion: 1, calendarVisibility: { hiddenCalendarIds: [], mode: "all" }, filters: [], view: { configVersion: 1, id: "week" } } }]],
    ["**/api/v1/users/settings", settings],
    ["**/api/v1/users/settings/document", { revision: 1, updatedAt: stamp, value: settings }],
    ["**/api/v1/tasks", { tasks: [] }],
    ["**/api/v1/event-deliveries", { items: [], nextCursor: null }],
    ["**/api/v1/announcements", { announcements: [], isAdmin: false }],
    ["**/api/v1/server", { email: true, pushPublicKey: null, socials: [], socialsWeb: [], syncProviders: [] }],
    ["**/api/v1/reminders", { calendars: {}, default: { allDay: null, minutesBefore: null }, events: {} }],
  ];
  await page.route(/^https?:\/\/[^/]+\/api\//, route => answer(route, []));
  for (const [url, body] of fixed) await page.route(url, route => answer(route, body));
  await page.route("**/api/stream?*", () => new Promise<void>(() => {}));
  await page.route(/\/api\/v1\/events(?:\?.*)?$/, route => {
    const method = route.request().method();
    if (method === "GET") return answer(route, { events: [...events.values()], deletedIds: [], serverTime: stamp });
    const body = route.request().postDataJSON() as { id: string; patch?: Partial<FixtureEvent> };
    const current = events.get(body.id)!;
    if (method === "DELETE") {
      events.delete(body.id);
      return answer(route, { ...current, revision: current.revision + 1, removed: true });
    }
    const saved = { ...current, ...body.patch, revision: current.revision + 1 };
    events.set(saved.id, saved);
    return answer(route, saved);
  });
}

/** Record what every frame shows of one event, from now until `stopWatch`. */
function watch(page: Page, id: string, input: "click" | "keydown" | "pointerup") {
  return page.evaluate(({ id, input }) => {
    const frames: Frame[] = [];
    const state = { frames, input: undefined as number | undefined, on: true };
    // The last matching input before the change is the one that made it.
    addEventListener(input, nativeEvent => { if (state.on) state.input = nativeEvent.timeStamp; }, { capture: true });
    const look = (): Look | null => {
      const block = [...document.querySelectorAll<HTMLElement>(`[data-time-event="${id}"]`)].find(item => !item.hasAttribute("data-ghost"));
      if (!block) return null;
      return {
        busy: block.hasAttribute("data-pending") || block.hasAttribute("data-dragging"),
        key: `${block.closest<HTMLElement>("[data-time-grid-column]")?.dataset.timeGridColumn} ${block.style.getPropertyValue("--event-top")} ${block.querySelector("[data-event-title]")?.textContent}`,
      };
    };
    const tick = () => {
      if (!state.on) return;
      frames.push({ at: performance.now(), look: look() });
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    (window as unknown as { latency: typeof state }).latency = state;
  }, { id, input });
}

async function stopWatch(page: Page): Promise<Sample> {
  const { frames, input } = await page.evaluate(async () => {
    const state = (window as unknown as { latency: { frames: Frame[]; input?: number; on: boolean } }).latency;
    // Ten frames beyond the last answer, so a late hand-over is still seen.
    for (let index = 0; index < 10; index++) await new Promise(resolve => requestAnimationFrame(resolve));
    state.on = false;
    return { frames: state.frames, input: state.input };
  });
  expect(input, "the input was seen").toBeDefined();
  const after = frames.filter(frame => frame.at >= input!);
  const last = after.at(-1)!.look;
  const shows = (frame: Frame) => frame.look?.key === last?.key;
  const seen = after.findIndex(shows);
  const free = after.findIndex(frame => shows(frame) && !frame.look?.busy);
  expect(free).toBeGreaterThanOrEqual(0);
  return {
    free: after[free]!.at - input!,
    reversals: after.slice(seen).filter(frame => !shows(frame)).length,
    seen: after[seen]!.at - input!,
  };
}

function percentile(values: number[], share: number) {
  const sorted = [...values].sort((a, b) => a - b);
  return Math.round(sorted[Math.ceil(sorted.length * share) - 1]!);
}

function report(name: string, samples: Sample[]) {
  const line = {
    name,
    samples: samples.length,
    seenP50: percentile(samples.map(item => item.seen), 0.5),
    seenP95: percentile(samples.map(item => item.seen), 0.95),
    freeP50: percentile(samples.map(item => item.free), 0.5),
    freeP95: percentile(samples.map(item => item.free), 0.95),
    framesBackToOld: samples.reduce((sum, item) => sum + item.reversals, 0),
  };
  console.log(`LATENCY ${JSON.stringify(line)}`);
  expect.soft(line.framesBackToOld, `${name}: frames that went back to the old value`).toBe(0);
}

async function open(page: Page, events: FixtureEvent[]) {
  await page.setViewportSize({ width: 1440, height: 1400 });
  await page.addInitScript(() => sessionStorage.setItem("musubi-mobile-web-test-bypass", "true"));
  await slowServer(page, events);
  await page.goto(`/app/p/${pageID}/week?date=2026-07-08`);
  await expect(page.locator(`[data-time-event="${events[0]!.id}"]`)).toBeVisible();
}

/** The refetch that follows a write is the last thing that can repaint it. */
const refetched = (page: Page) =>
  page.waitForResponse(response => response.request().method() === "GET" && /\/api\/v1\/events\?/.test(response.url()));

test("edit: from Save to the first frame with the new title", async ({ page }) => {
  await open(page, [event("edited", 8, 9)]);
  const samples: Sample[] = [];
  for (let index = 0; index < SAMPLES; index++) {
    await page.locator('[data-time-event="edited"]').click();
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    await page.getByRole("textbox", { name: "Event title" }).fill(`Title ${index}`);
    await watch(page, "edited", "click");
    const done = refetched(page);
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await done;
    samples.push(await stopWatch(page));
    await page.getByRole("button", { name: "Close event details" }).click();
  }
  report("edit", samples);
});

test("drag: from release to the event lying at its new time", async ({ page }) => {
  await open(page, [event("dragged", 8, 9)]);
  const samples: Sample[] = [];
  for (let index = 0; index < SAMPLES; index++) {
    const box = (await page.locator('[data-time-event="dragged"]').boundingBox())!;
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x, y + (index % 2 ? -1 : 1) * box.height, { steps: 6 });
    await watch(page, "dragged", "pointerup");
    const done = refetched(page);
    await page.mouse.up();
    await done;
    samples.push(await stopWatch(page));
  }
  report("drag", samples);
});

test("keyboard move: from Alt+Arrow to the event at its new time", async ({ page }) => {
  await open(page, [event("nudged", 8, 9)]);
  const samples: Sample[] = [];
  for (let index = 0; index < SAMPLES; index++) {
    await page.locator('[data-time-event="nudged"]').focus();
    await watch(page, "nudged", "keydown");
    const done = refetched(page);
    await page.keyboard.press(index % 2 ? "Alt+ArrowUp" : "Alt+ArrowDown");
    await done;
    samples.push(await stopWatch(page));
  }
  report("keyboard move", samples);
});

test("delete: from confirming to the first frame without the event", async ({ page }) => {
  const events = Array.from({ length: SAMPLES }, (_, index) => event(`removed-${index}`, 6 + (index % 5), 6 + 2 * Math.floor(index / 5)));
  await open(page, events);
  const samples: Sample[] = [];
  for (const { id } of events) {
    await page.locator(`[data-time-event="${id}"]`).click();
    await page.getByRole("button", { name: "More event actions" }).click();
    await page.getByRole("menuitem", { name: "Delete" }).click();
    await watch(page, id, "click");
    const done = refetched(page);
    await page.getByRole("button", { name: "Delete", exact: true }).click();
    await done;
    samples.push(await stopWatch(page));
  }
  report("delete", samples);
});
