import type { Page, Route } from "@playwright/test";
import { expect, test } from "./external-brand";

const pageID = "11111111-1111-4111-8111-111111111111";
const calendarID = "00000000-0000-4000-8000-000000000601";
const stamp = "2026-07-06T06:00:00.000Z";
const user = "changes-user";
const saved = {
  id: "review", title: "Design review", start: "2026-07-08T09:00:00.000Z", end: "2026-07-08T10:00:00.000Z", revision: 1, calendars: [calendarID],
  originCalendarID: calendarID, creatorID: user, color: "#b3492f", isAllDay: false, isCanceled: false, hasAttendees: false,
  organizer: "changes@example.invalid", recurrence: null,
};
type Saved = Omit<typeof saved, "recurrence"> & { recurrence: string | null };
/** `part` is an event of its own that was taken out of the series `event`. */
type Held = { event: Saved; part?: Saved };

/** The server holds the `first` event; `write` decides what it says to a change.
 * Unless it `checksUser`, it is one from before that check. */
async function open(page: Page, write: (route: Route, held: Held) => Promise<void> | void, checksUser = false, first: Saved = saved) {
  const answer = (route: Route, json: unknown) => route.fulfill({
    headers: checksUser ? { "x-musubi-user-checked": route.request().headers()["x-request-id"] ?? "" } : {}, json,
  });
  const held: Held = { event: first };
  const settings = { dateFormat: "dmy", defaultCalendarView: "week", notificationsOnByDefault: false, onboarded: true, theme: "light", timeFormat: "24h", weekStartsOn: "monday" };
  const fixed: [string, unknown][] = [
    ["**/api/auth/get-session", { session: { id: "changes-session", userId: user, createdAt: stamp, updatedAt: stamp, expiresAt: "2030-01-01T00:00:00Z", token: "fixture" }, user: { id: user, name: "Changes", email: "changes@example.invalid", emailVerified: true, createdAt: stamp, updatedAt: stamp, image: null } }],
    ["**/api/v1/calendars", [{ id: calendarID, name: "Personal", color: "#b3492f", creatorID: user, members: [], role: "owner", isDefault: true }]],
    ["**/api/v1/pages", [{ id: pageID, name: "My calendar", position: 0, revision: 1, isDefault: true, createdAt: stamp, updatedAt: stamp, config: { schemaVersion: 1, calendarVisibility: { hiddenCalendarIds: [], mode: "all" }, filters: [], view: { configVersion: 1, id: "week" } } }]],
    ["**/api/v1/users/settings", settings],
    ["**/api/v1/users/settings/document", { revision: 1, updatedAt: stamp, value: settings }],
    ["**/api/v1/tasks", { tasks: [] }],
    ["**/api/v1/event-deliveries", { items: [], nextCursor: null }],
    ["**/api/v1/announcements", { announcements: [], isAdmin: false }],
    ["**/api/v1/server", { email: true, pushPublicKey: null, socials: [], socialsWeb: [], syncProviders: [] }],
    ["**/api/v1/reminders", { calendars: {}, default: { allDay: null, minutesBefore: null }, events: {} }],
  ];
  await page.route(/^https?:\/\/[^/]+\/api\//, (route) => answer(route, []));
  for (const [url, json] of fixed) await page.route(url, (route) => answer(route, json));
  await page.route("**/api/stream?*", () => new Promise<void>(() => {}));
  await page.route(/\/api\/v1\/events(?:\?.*)?$/, (route) => route.request().method() === "GET"
    ? answer(route, { events: [held.event, ...(held.part ? [held.part] : [])], deletedIds: [], serverTime: stamp })
    : write(route, held));
  await page.addInitScript(() => sessionStorage.setItem("musubi-mobile-web-test-bypass", "true"));
  await page.goto(`/app/p/${pageID}/week?date=2026-07-08`);
  await expect(page.locator(`[data-time-event^="${first.id}"]`).first()).toBeVisible();
}

test("a new event is there at once, and a refusal keeps what was entered", async ({ page }) => {
  let answer: (() => void) | undefined;
  const ids: string[] = [];
  await open(page, async (route, held) => {
    const entered = route.request().postDataJSON() as Saved;
    ids.push(entered.id);
    if (ids.length === 1) {
      await new Promise<void>((resolve) => { answer = resolve; });
      return route.fulfill({ json: { error: "You can no longer edit this calendar." }, status: 403 });
    }
    held.event = { ...entered, revision: 1 };
    return route.fulfill({ json: held.event, status: 201 });
  });
  const added = page.locator("[data-time-event]").filter({ hasText: "Release check" });
  await page.getByRole("button", { name: "Create event, meeting or task" }).click();
  await page.getByRole("menuitem", { name: "Event" }).click();
  await page.getByRole("textbox", { name: "Event title" }).fill("Release check");
  await page.getByRole("dialog", { name: "Create event" }).getByRole("button", { exact: true, name: "Create" }).click();
  await expect(page.getByRole("dialog", { name: "Create event" })).toHaveCount(0);
  await expect(added).toHaveCount(1);
  await expect.poll(() => answer).toBeTruthy();
  answer!();
  await expect(added).toHaveCount(0);
  await expect(news(page)).toContainText("“Release check” was not saved.");

  await page.getByRole("button", { exact: true, name: "Review" }).click();
  await page.getByRole("button", { name: "Try again: Release check" }).click();
  await expect(added).toHaveCount(1);
  await expect(news(page)).toHaveText("");
  expect(new Set(ids).size).toBe(1);
});

const block = (page: Page) => page.locator('[data-time-event="review"]');
const top = (page: Page) => block(page).evaluate((element) => element.style.getPropertyValue("--event-top"));
const news = (page: Page) => page.locator("[data-unsaved-changes]");

async function drag(page: Page) {
  const box = (await block(page).boundingBox())!;
  const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y + box.height, { steps: 6 });
  await page.mouse.up();
}

async function rename(page: Page, title: string) {
  await block(page).click();
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await page.getByRole("textbox", { name: "Event title" }).fill(title);
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await page.getByRole("button", { name: "Close event details" }).click();
}

test("a refused move returns, says why, and can be sent again", async ({ page }) => {
  let refuse: (() => void) | undefined;
  let writes = 0;
  await open(page, async (route, held) => {
    if (++writes === 1) {
      await new Promise<void>((resolve) => { refuse = resolve; });
      return route.fulfill({ json: { error: "You can no longer edit this calendar." }, status: 403 });
    }
    held.event = { ...saved, ...(route.request().postDataJSON() as { patch: Partial<Saved> }).patch, revision: 2 };
    return route.fulfill({ json: held.event });
  });
  const before = await top(page);
  await drag(page);
  await expect.poll(() => top(page)).not.toBe(before);
  const moved = await top(page);
  await expect(page.getByText("Event moved.")).toBeVisible();
  refuse!();
  await expect.poll(() => top(page)).toBe(before);
  await expect(news(page)).toContainText("“Design review” was not saved.");
  await expect(page.getByText("Event moved.")).toHaveCount(0);

  await page.getByRole("button", { exact: true, name: "Review" }).click();
  await expect(page.getByRole("dialog", { name: "Unsaved changes" })).toBeVisible();
  await page.getByRole("button", { name: "Try again: Design review" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect.poll(() => top(page)).toBe(moved);
  await expect(news(page)).toHaveText("");
});

test("two titles of one event are both shown until the person chooses", async ({ page }) => {
  await open(page, (route, held) => {
    const { expectedRevision, patch, revision } = route.request().postDataJSON() as { expectedRevision?: number; patch: Partial<Saved>; revision?: number };
    if ((expectedRevision ?? revision) === 1) {
      held.event = { ...saved, revision: 2, title: "Retro" };
      return route.fulfill({ json: { code: "event-revision-conflict", current: held.event, currentRevision: 2, error: "Changed elsewhere.", localCommitted: false }, status: 409 });
    }
    held.event = { ...held.event, ...patch, revision: 3 };
    return route.fulfill({ json: held.event });
  });
  await rename(page, "Planning");
  await expect(block(page)).toContainText("Retro");
  await page.getByRole("button", { exact: true, name: "Review" }).click();
  const dialog = page.getByRole("dialog", { name: "Unsaved changes" });
  await expect(dialog).toContainText("Yours: Planning");
  await expect(dialog).toContainText("Theirs: Retro");
  await dialog.getByRole("button", { name: "Use mine: Retro" }).click();
  await expect(block(page)).toContainText("Planning");
  await expect(news(page)).toHaveText("");
});

test("a lost answer keeps the change on screen and asks with the same key", async ({ page }) => {
  const keys: (string | undefined)[] = [];
  let reachable = false;
  await open(page, (route, held) => {
    keys.push(route.request().headers()["idempotency-key"]);
    if (!reachable) return route.abort("connectionreset");
    held.event = { ...saved, ...(route.request().postDataJSON() as { patch: Partial<Saved> }).patch, revision: 2 };
    return route.fulfill({ json: held.event });
  });
  await rename(page, "Planning");
  await expect(news(page)).toHaveText("Waiting for the server. 1 change not saved yet.");
  await expect(block(page)).toContainText("Planning");
  reachable = true;
  await page.getByRole("button", { name: "Try now" }).click();
  await expect(news(page)).toHaveText("");
  await expect(block(page)).toContainText("Planning");
  expect(keys.length).toBeGreaterThan(1);
  expect(new Set(keys).size).toBe(1);
  expect(keys[0]).toBeTruthy();
});

test("a repeat that an older server refuses does not hide that the change was saved", async ({ page }) => {
  let writes = 0;
  await open(page, (route, held) => {
    if (++writes > 1) return route.fulfill({ json: { error: "You can no longer edit this calendar." }, status: 403 });
    held.event = { ...saved, ...(route.request().postDataJSON() as { patch: Partial<Saved> }).patch, revision: 2 };
    return route.abort("connectionreset");
  });
  await rename(page, "Planning");
  await expect.poll(() => writes).toBe(2);
  await expect(news(page)).toHaveText("");
  await expect(block(page)).toContainText("Planning");
});

for (const checksUser of [true, false]) test(`another account in the same browser neither saves nor sees a waiting change, ${checksUser ? "current" : "older"} server`, async ({ page }) => {
  let session = user;
  let saves = 0;
  const askedFor: (string | undefined)[] = [];
  await open(page, (route) => {
    const expected = route.request().headers()["x-musubi-expected-user"];
    askedFor.push(expected);
    if (checksUser && expected !== session) {
      return route.fulfill({ json: { code: "session-user-changed", error: "You are signed in to another account. No changes were saved.", localCommitted: false }, status: 412 });
    }
    if (session !== user) saves += 1;
    return route.abort("connectionreset");
  }, checksUser);
  await rename(page, "Planning");
  await expect(news(page)).toHaveText("Waiting for the server. 1 change not saved yet.");
  session = "other-user";
  await page.route("**/api/auth/get-session", (route) => route.fulfill({ json: {
    session: { id: "other-session", userId: "other-user", createdAt: stamp, updatedAt: stamp, expiresAt: "2030-01-01T00:00:00Z", token: "fixture" },
    user: { id: "other-user", name: "Other", email: "other@example.invalid", emailVerified: true, createdAt: stamp, updatedAt: stamp, image: null },
  } }));
  await page.getByRole("button", { name: "Try now" }).click();
  await expect(page.getByText("You are signed in to another account. 1 change may not have been saved.")).toBeVisible();
  await expect(block(page)).toContainText("Design review");
  await expect(page.getByText("Planning")).toHaveCount(0);
  expect(saves).toBe(0);
  expect(new Set(askedFor)).toEqual(new Set([user]));
});

test("an occurrence moved out of its series is never missing, and is saved only when both are", async ({ page }) => {
  const series = { ...saved, id: "00000000-0000-4000-8000-000000000602", recurrence: "RRULE:FREQ=DAILY;COUNT=2" };
  const parts: Saved[] = [];
  let answer: (() => void) | undefined;
  let server!: Held;
  await open(page, async (route, held) => {
    server = held;
    if (route.request().method() === "PATCH") {
      held.event = { ...held.event, ...(route.request().postDataJSON() as { patch: Partial<Saved> }).patch, revision: held.event.revision + 1 };
      return route.fulfill({ json: held.event });
    }
    const part = route.request().postDataJSON() as Saved;
    parts.push(part);
    const refuses = parts.length === 1;
    await new Promise<void>((resolve) => { answer = resolve; });
    if (refuses) return route.fulfill({ json: { error: "You can no longer edit this calendar." }, status: 403 });
    held.part = { ...part, revision: 1 };
    return route.fulfill({ json: held.part, status: 201 });
  }, false, series);
  const blocks = page.locator("[data-time-event]").filter({ hasText: "Design review" });
  const tops = () => blocks.evaluateAll((all) => all.map((element) => (element as HTMLElement).style.getPropertyValue("--event-top")).sort());
  await expect(blocks).toHaveCount(2);
  const before = await tops();
  await blocks.first().focus();
  await page.keyboard.press("Alt+ArrowDown");
  await page.getByRole("button", { exact: true, name: "This event" }).click();

  await expect.poll(() => parts.length).toBe(1);
  expect(server.event.recurrence).toContain("EXDATE");
  await expect(blocks).toHaveCount(2);
  await expect.poll(tops).not.toEqual(before);
  const moved = await tops();
  await expect(page.getByText(/^Design review now /)).toHaveCount(0);
  answer!();
  await expect(news(page)).toContainText("“Design review” was not saved.");
  await expect(news(page)).toContainText("The series is as it was.");
  expect(server.event.recurrence).toBe(series.recurrence);
  await expect.poll(tops).toEqual(before);
  await expect(page.getByText(/^Design review now /)).toHaveCount(0);

  await page.getByRole("button", { exact: true, name: "Review" }).click();
  await page.getByRole("button", { name: "Try again: Design review" }).click();
  await expect.poll(() => parts.length).toBe(2);
  expect(parts[1]).toEqual(parts[0]);
  answer!();
  await expect(news(page)).toHaveText("");
  await expect.poll(tops).toEqual(moved);
  expect(server.event.recurrence).toContain("EXDATE");
});
