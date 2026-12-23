import type { Page, Route } from "@playwright/test";
import { expect } from "../e2e/external-brand";

const LATENCY_MS = 200;
export const SAMPLES = Number(process.env.LATENCY_SAMPLES ?? 20);
export const pageID = "11111111-1111-4111-8111-111111111111";
export const calendarID = "00000000-0000-4000-8000-000000000601";
export const userID = "latency-user";
const stamp = "2026-07-06T06:00:00.000Z";

type Look = { busy: boolean; key: string };
type Frame = { at: number; look: Look | null };
export type Sample = { free: number; reversals: number; seen: number };

/** Every API answer takes LATENCY_MS. */
export async function answer(route: Route, body: unknown, status = 200) {
  await new Promise(resolve => setTimeout(resolve, LATENCY_MS));
  await route.fulfill({ body: JSON.stringify(body), contentType: "application/json", status });
}

/** An account with one calendar and nothing in it. */
export async function slowServer(page: Page) {
  await page.setViewportSize({ width: 1440, height: 1400 });
  await page.addInitScript(() => sessionStorage.setItem("musubi-mobile-web-test-bypass", "true"));
  const settings = { dateFormat: "dmy", defaultCalendarView: "week", notificationsOnByDefault: false, onboarded: true, theme: "light", timeFormat: "24h", weekStartsOn: "monday" };
  const fixed: [string | RegExp, unknown][] = [
    ["**/api/auth/get-session", { session: { id: "latency-session", userId: userID, createdAt: stamp, updatedAt: stamp, expiresAt: "2030-01-01T00:00:00Z", token: "fixture" }, user: { id: userID, name: "Latency", email: "latency@example.invalid", emailVerified: true, createdAt: stamp, updatedAt: stamp, image: null } }],
    ["**/api/v1/calendars", [{ id: calendarID, name: "Personal", color: "#b3492f", creatorID: userID, members: [], role: "owner", isDefault: true }]],
    ["**/api/v1/pages", [{ id: pageID, name: "My calendar", position: 0, revision: 1, isDefault: true, createdAt: stamp, updatedAt: stamp, config: { schemaVersion: 1, calendarVisibility: { hiddenCalendarIds: [], mode: "all" }, filters: [], view: { configVersion: 1, id: "week" } } }]],
    ["**/api/v1/users/settings", settings],
    ["**/api/v1/users/settings/document", { revision: 1, updatedAt: stamp, value: settings }],
    ["**/api/v1/tasks", { tasks: [] }],
    [/\/api\/v1\/events(?:\?.*)?$/, { events: [], deletedIds: [], serverTime: stamp }],
    ["**/api/v1/event-deliveries", { items: [], nextCursor: null }],
    ["**/api/v1/announcements", { announcements: [], isAdmin: false }],
    ["**/api/v1/server", { email: true, pushPublicKey: null, socials: [], socialsWeb: [], syncProviders: [] }],
    ["**/api/v1/reminders", { calendars: {}, default: { allDay: null, minutesBefore: null }, events: {} }],
  ];
  await page.route(/^https?:\/\/[^/]+\/api\//, route => answer(route, []));
  for (const [url, body] of fixed) await page.route(url, route => answer(route, body));
  await page.route("**/api/stream?*", () => new Promise<void>(() => {}));
}

/**
 * Record what every frame shows of one thing, from now until `stopWatch`.
 * `look` runs in the page and says how that thing looks, or null without it.
 */
export function watch(page: Page, id: string, input: "click" | "keydown" | "pointerup", look: (id: string) => Look | null) {
  return page.evaluate(({ id, input, source }) => {
    const look = new Function(`return (${source})`)() as (id: string) => Look | null;
    const frames: Frame[] = [];
    const state = { frames, input: undefined as number | undefined, on: true };
    // The last matching input before the change is the one that made it.
    addEventListener(input, nativeEvent => { if (state.on) state.input = nativeEvent.timeStamp; }, { capture: true });
    const tick = () => {
      if (!state.on) return;
      frames.push({ at: performance.now(), look: look(id) });
      requestAnimationFrame(tick);
    };
    (window as unknown as { latency: typeof state }).latency = state;
    // The first frame is what the change starts from.
    return new Promise<void>(resolve => requestAnimationFrame(() => { tick(); resolve(); }));
  }, { id, input, source: look.toString() });
}

export async function stopWatch(page: Page): Promise<Sample> {
  const { frames, input } = await page.evaluate(async () => {
    const state = (window as unknown as { latency: { frames: Frame[]; input?: number; on: boolean } }).latency;
    // Ten quiet frames beyond the last answer, so a late hand-over is still seen.
    for (let quiet = 0; quiet < 10; quiet++) {
      await new Promise(resolve => requestAnimationFrame(resolve));
      const [previous, now] = state.frames.slice(-2);
      if (now!.look?.busy || now!.look?.key !== previous!.look?.key) quiet = 0;
    }
    state.on = false;
    return { frames: state.frames, input: state.input };
  });
  expect(input, "the input was seen").toBeDefined();
  const after = frames.filter(frame => frame.at >= input!);
  const last = after.at(-1)!.look;
  expect(frames[0]!.look?.key, "the change was seen").not.toBe(last?.key);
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

export function report(name: string, samples: Sample[]) {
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
