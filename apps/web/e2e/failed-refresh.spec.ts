import AxeBuilder from "@axe-core/playwright";
import type { Page, Route } from "@playwright/test";
import { standsStill } from "../src/tests/settled";
import { pageID, saved, signedInAnswers, stamp, type Saved } from "./changes-calendar";
import { expect, test } from "./external-brand";

type Answer = (route: Route) => Promise<void>;
const status = (code: number, headers = {}): Answer => (route) => route.fulfill({ headers, json: { error: "Unavailable" }, status: code });
/** What a public network says to every request before the person signs in to it. */
const networkPage: Answer = (route) => route.fulfill({ body: "<!doctype html><title>Sign in to the network</title>", contentType: "text/html" });
const events = /\/api\/v1\/events(?:\?.*)?$/;
const api = /^https?:\/\/[^/]+\/api\//;

/** A server that holds one event and no task. While `reads` or `writes` is set, it answers with that instead. */
async function start(page: Page) {
  const server = {
    event: saved as Saved,
    keys: { event: [] as (string | undefined)[], task: [] as (string | undefined)[] },
    reads: undefined as Answer | undefined,
    saves: { event: 0, task: 0 },
    tasks: [] as unknown[],
    writes: undefined as Answer | undefined,
  };
  const write = (kind: "event" | "task", save: (body: never) => unknown): Answer => (route) => {
    server.keys[kind].push(route.request().headers()["idempotency-key"]);
    if (server.writes) return server.writes(route);
    server.saves[kind] += 1;
    return route.fulfill({ json: save(route.request().postDataJSON() as never) });
  };
  const saveEvent = write("event", ({ patch }: { patch: Partial<Saved> }) => (server.event = { ...server.event, ...patch, revision: 2 }));
  const saveTask = write("task", (body: object) => {
    const task = { creatorID: saved.creatorID, ...body, revision: 1 };
    server.tasks = [task];
    return { localCommitted: true, task };
  });
  await page.route(api, (route) => route.fulfill({ json: [] }));
  for (const [url, json] of signedInAnswers) await page.route(url, (route) => route.fulfill({ json }));
  await page.route("**/api/stream?*", () => new Promise<void>(() => {}));
  await page.route("**/api/v1/tasks", (route) => route.fulfill({ json: { tasks: server.tasks } }));
  await page.route(events, (route) => route.request().method() === "GET"
    ? route.fulfill({ json: { deletedIds: [], events: [server.event], serverTime: stamp } })
    : saveEvent(route));
  await page.route(api, (route) => route.request().method() === "GET" && server.reads ? server.reads(route) : route.fallback());
  await page.route("**/api/v1/task-mutations", saveTask);
  await page.addInitScript(() => sessionStorage.setItem("musubi-mobile-web-test-bypass", "true"));
  return server;
}

const week = `/app/p/${pageID}/week?date=2026-07-08`;
const block = (page: Page) => page.locator('[data-time-event="review"]');
const news = (page: Page) => page.locator("[data-unsaved-changes]");
const errorScreen = (page: Page) => page.getByRole("heading", { name: "We could not open this calendar." });

async function open(page: Page) {
  const server = await start(page);
  await page.goto(week);
  await expect(block(page)).toBeVisible();
  return server;
}

async function rename(page: Page, title: string) {
  await block(page).click();
  await page.getByRole("button", { exact: true, name: "Edit" }).click();
  await page.getByRole("textbox", { name: "Event title" }).fill(title);
  await page.getByRole("button", { exact: true, name: "Save" }).click();
  await page.getByRole("button", { name: "Close event details" }).click();
}

async function addTask(page: Page, title: string) {
  await page.getByRole("button", { name: "Create event, meeting or task" }).click();
  await page.getByRole("menuitem", { exact: true, name: "Task" }).click();
  const editor = page.getByRole("dialog", { name: "New task" });
  await editor.getByRole("textbox", { exact: true, name: "Title" }).fill(title);
  await page.getByRole("button", { exact: true, name: "Save task" }).click();
  await expect(editor).toHaveCount(0);
}

/** Judges what is on screen once it stands still: a layer that is still opening is see-through. */
async function expectAccessible(page: Page) {
  await page.evaluate(standsStill, null);
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
}

/** Keeps every message about a refresh that a screen reader gets from now on. */
async function hearRefresh(page: Page) {
  await page.evaluate(() => {
    const heard: string[] = [];
    const last = new Map<Element, string>();
    const listen = () => document.querySelectorAll('[aria-live], [role="alert"], [role="status"]').forEach((region) => {
      const text = region.textContent ?? "";
      if (last.get(region) === text) return;
      last.set(region, text);
      if (text.includes("could not be refreshed")) heard.push(text);
    });
    listen();
    new MutationObserver(listen).observe(document.body, { characterData: true, childList: true, subtree: true });
    Object.assign(window, { heard });
  });
  return () => page.evaluate(() => (window as unknown as { heard: string[] }).heard);
}

/** Tries to reload and stays. */
async function expectReloadAsks(page: Page) {
  const asked = page.waitForEvent("dialog");
  await page.evaluate(() => void setTimeout(() => location.reload()));
  const dialog = await asked;
  expect(dialog.type()).toBe("beforeunload");
  await dialog.dismiss();
}

test("a refresh that fails keeps the calendar and what waits, and each change is saved once", async ({ page }) => {
  // The pauses between the attempts grow up to half a minute.
  test.slow();
  const server = await open(page);
  server.reads = server.writes = status(502);
  await rename(page, "Planning");
  await addTask(page, "Pack the samples");
  await page.getByRole("button", { name: "Refresh from server" }).click();
  await expect(news(page)).toHaveText("The calendar could not be refreshed. 2 changes not saved yet.");
  await expect(page.getByRole("button", { exact: true, name: "Try again" })).toBeVisible();
  await expect(block(page)).toContainText("Planning");
  await expect(errorScreen(page)).toHaveCount(0);
  await expectAccessible(page);
  await expectReloadAsks(page);
  await expect(block(page)).toContainText("Planning");
  expect(server.saves).toEqual({ event: 0, task: 0 });

  server.reads = server.writes = undefined;
  await expect(news(page)).toHaveText("", { timeout: 40_000 });
  await expect(block(page)).toContainText("Planning");
  expect(server.saves).toEqual({ event: 1, task: 1 });
  for (const keys of Object.values(server.keys)) {
    expect(keys[0]).toBeTruthy();
    expect(new Set(keys).size).toBe(1);
  }
  // Nothing waits, so this one does not ask.
  await page.reload();
  await expect(block(page)).toContainText("Planning");
  expect(server.saves).toEqual({ event: 1, task: 1 });
});

for (const code of [500, 503, 504]) test(`the calendar stays when a refresh ends with ${code}, and Try again reads it`, async ({ page }) => {
  const server = await open(page);
  // The app waits as long as the server says, so only the person reads sooner.
  server.reads = status(code, { "retry-after": "600" });
  const heard = await hearRefresh(page);
  const refresh = page.getByRole("button", { name: "Refresh from server" });
  await refresh.click();
  await expect(news(page)).toHaveText("The calendar could not be refreshed.");
  // The whole refresh is over, and its failure left no second notice in front of this one.
  await expect(refresh).toBeEnabled();
  expect(await page.getByRole("button", { exact: true, name: "Try again" }).isVisible()).toBe(true);
  expect(await heard()).toEqual(["The calendar could not be refreshed."]);
  await expect(block(page)).toBeVisible();
  server.event = { ...saved, title: "Retro" };
  server.reads = undefined;
  await page.getByRole("button", { exact: true, name: "Try again" }).click();
  await expect(block(page)).toContainText("Retro");
  await expect(news(page)).toHaveText("");
});

test("a refresh that fails beside the calendar is told once as well", async ({ page }) => {
  const server = await open(page);
  server.reads = (route) => new URL(route.request().url()).pathname === "/api/v1/announcements" ? status(503)(route) : route.fallback();
  const heard = await hearRefresh(page);
  const refresh = page.getByRole("button", { name: "Refresh from server" });
  await refresh.click();
  await expect(page.getByRole("alert").filter({ hasText: "The server could not be refreshed." })).toBeVisible();
  await expect(refresh).toBeEnabled();
  await expect(news(page)).toHaveText("");
  expect(await heard()).toEqual(["The server could not be refreshed."]);
});

const silences: [string, Answer][] = [
  ["no connection", (route) => route.abort("connectionrefused")],
  ["no answer in time", () => new Promise<void>(() => {})],
  ["the page of a public network", networkPage],
];
for (const [name, answer] of silences) test(`the calendar stays when a refresh ends with ${name}, and it is read again by itself`, async ({ page }) => {
  // The app's own limit of ten seconds, shorter.
  await page.addInitScript(() => {
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    AbortSignal.timeout = (ms) => timeout(Math.min(ms, 1_000));
  });
  const server = await open(page);
  server.reads = answer;
  await page.getByRole("button", { name: "Refresh from server" }).click();
  await expect(news(page)).toHaveText("The calendar could not be refreshed.");
  await expect(block(page)).toBeVisible();
  server.event = { ...saved, title: "Retro" };
  server.reads = undefined;
  await expect(block(page)).toContainText("Retro", { timeout: 20_000 });
  await expect(news(page)).toHaveText("");
});

test("moving to dates that cannot be read keeps the calendar and reads them later by itself", async ({ page }) => {
  const server = await open(page);
  server.reads = status(503);
  await page.getByRole("gridcell", { name: "Wednesday, July 15, 2026" }).click();
  await expect(news(page)).toHaveText("These dates could not be loaded.");
  await expect(errorScreen(page)).toHaveCount(0);
  server.event = { ...saved, end: "2026-07-15T10:00:00.000Z", start: "2026-07-15T09:00:00.000Z", title: "Retro" };
  server.reads = undefined;
  await expect(block(page)).toContainText("Retro", { timeout: 40_000 });
  await expect(news(page)).toHaveText("");
});

for (const code of [401, 403, 404]) test(`a ${code} replaces the calendar, names what waits and asks before leaving`, async ({ page }) => {
  const server = await open(page);
  server.writes = status(502);
  await rename(page, "Planning");
  await expect(news(page)).toHaveText("Waiting for the server. 1 change not saved yet.");
  server.reads = (route) => events.test(route.request().url()) ? status(code)(route) : route.fallback();
  await page.getByRole("button", { name: "Refresh from server" }).click();
  await expect(errorScreen(page)).toBeVisible();
  await expect(page.getByText("Not saved yet: “Planning”.")).toBeVisible();
  await expectAccessible(page);
  await expectReloadAsks(page);

  server.reads = server.writes = undefined;
  await page.getByRole("button", { exact: true, name: "Try again" }).click();
  await expect(block(page)).toContainText("Planning");
  await expect(errorScreen(page)).toHaveCount(0);
});

const outdated: [string, Answer][] = [
  ["426", status(426)],
  ["data the app cannot read", (route) => route.fulfill({ json: { moved: true } })],
];
for (const [name, answer] of outdated) test(`a refresh that ends with ${name} asks for a reload and names what waits`, async ({ page }) => {
  // The pauses between the attempts to save grow up to half a minute.
  test.slow();
  const server = await open(page);
  server.writes = status(502);
  await rename(page, "Planning");
  await expect(news(page)).toHaveText("Waiting for the server. 1 change not saved yet.");
  server.reads = (route) => events.test(route.request().url()) ? answer(route) : route.fallback();
  await page.getByRole("button", { name: "Refresh from server" }).click();
  await expect(news(page)).toHaveText("The calendar could not be refreshed. Reload the page. Not saved yet: “Planning”.");
  await expect(block(page)).toContainText("Planning");
  await expect(errorScreen(page)).toHaveCount(0);
  await expectAccessible(page);

  const asked = page.waitForEvent("dialog");
  const click = page.getByRole("button", { exact: true, name: "Reload" }).click();
  const dialog = await asked;
  expect(dialog.type()).toBe("beforeunload");
  await dialog.dismiss();
  await click;
  await expect(block(page)).toContainText("Planning");

  // Reading by hand still works, and an answer the app understands ends the news.
  server.reads = server.writes = undefined;
  await page.getByRole("button", { name: "Refresh from server" }).click();
  await expect(news(page)).toHaveText("", { timeout: 40_000 });
  await expect(block(page)).toContainText("Planning");
  expect(server.saves).toEqual({ event: 1, task: 0 });
});

test("the page of a public network saves nothing, ends no session and loses no change", async ({ page }) => {
  // The pauses between the attempts to save grow up to half a minute.
  test.slow();
  const server = await open(page);
  server.reads = server.writes = networkPage;
  await rename(page, "Planning");
  await expect(news(page)).toHaveText(/1 change not saved yet\.$/);
  const session = page.waitForResponse("**/api/auth/get-session");
  await page.evaluate(() => window.dispatchEvent(new Event("musubi:auth-expired")));
  await (await session).finished();
  await page.getByRole("button", { name: "Refresh from server" }).click();
  await expect(news(page)).toHaveText("The calendar could not be refreshed. 1 change not saved yet.");
  await expect(block(page)).toContainText("Planning");
  expect(server.saves).toEqual({ event: 0, task: 0 });

  server.reads = server.writes = undefined;
  await expect(news(page)).toHaveText("", { timeout: 40_000 });
  await expect(block(page)).toContainText("Planning");
  expect(server.saves).toEqual({ event: 1, task: 0 });
});

test("a change refused with 426 can be read, offers a reload and asks before it is lost", async ({ page }) => {
  const server = await open(page);
  server.writes = status(426);
  await rename(page, "Planning");
  const message = "Your changes could not be saved. Reload the page. Not saved yet: “Design review”.";
  await expect(news(page)).toHaveText(message);
  await page.getByRole("button", { exact: true, name: "Review" }).click();
  const review = page.getByRole("dialog", { name: "Unsaved changes" });
  await expect(review.getByText(message)).toBeVisible();
  await expect(review.getByText("Planning")).toBeVisible();
  await expectAccessible(page);

  const asked = page.waitForEvent("dialog");
  const click = review.getByRole("button", { exact: true, name: "Reload" }).click();
  const dialog = await asked;
  expect(dialog.type()).toBe("beforeunload");
  await dialog.dismiss();
  await click;
  await expect(review.getByText("Planning")).toBeVisible();

  server.writes = undefined;
  await review.getByRole("button", { name: /^Try again/ }).click();
  await expect(news(page)).toHaveText("");
  await expect(block(page)).toContainText("Planning");
  expect(server.saves).toEqual({ event: 1, task: 0 });
});

test("a change that may have been saved before a 426 is not sent again and is not called unsaved", async ({ page }) => {
  const server = await open(page);
  let sent = 0;
  // The server is replaced by a newer one while the change is on its way. It still says whose session it is.
  server.writes = (route) => {
    sent += 1;
    if (sent > 1) return status(426)(route);
    server.reads = (read) => read.request().url().includes("/api/auth/") ? read.fallback() : status(426)(read);
    return status(502)(route);
  };
  await rename(page, "Planning");
  await expect(news(page)).toHaveText(/ Reload the page\. Not confirmed: “Design review”\.$/);
  await page.getByRole("button", { exact: true, name: "Review" }).click();
  const review = page.getByRole("dialog", { name: "Unsaved changes" });
  await expect(review.getByText("It may have been saved. Reload the page to find out.")).toBeVisible();
  await expect(review.getByText("Planning")).toBeVisible();
  await expect(review.getByRole("button", { exact: true, name: "Reload" })).toBeVisible();
  await expect(review.getByRole("button", { name: /^Try again/ })).toHaveCount(0);
  await expectAccessible(page);
  await page.evaluate(() => {
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("online"));
  });
  await page.evaluate(() => fetch("/api/v1/pages"));
  expect(sent).toBe(2);
  await expectReloadAsks(page);
});

test("an account without a calendar page names what waits", async ({ page }) => {
  const server = await open(page);
  server.writes = status(502);
  await rename(page, "Planning");
  await expect(news(page)).toHaveText("Waiting for the server. 1 change not saved yet.");
  server.reads = (route) => new URL(route.request().url()).pathname === "/api/v1/pages" ? route.fulfill({ json: [] }) : route.fallback();
  await page.getByRole("button", { name: "Refresh from server" }).click();
  await expect(page.getByRole("heading", { name: "No calendar pages available." })).toBeVisible();
  await expect(page.getByText("Not saved yet: “Planning”.")).toBeVisible();
  await expectReloadAsks(page);
});

test("a first load that this version cannot read offers a reload", async ({ page }) => {
  const server = await start(page);
  server.reads = (route) => events.test(route.request().url()) ? status(426)(route) : route.fallback();
  // The page is loaded twice here; each check starts when the app has its answer, not while its code still loads.
  const answered = (code: number) => page.waitForResponse((response) => events.test(response.url()) && response.status() === code);
  const refused = answered(426);
  await page.goto(week);
  await refused;
  await expect(errorScreen(page)).toBeVisible();
  await expect(page.getByRole("button", { name: "Try again" })).toHaveCount(0);
  server.reads = undefined;
  const read = answered(200);
  await page.getByRole("button", { exact: true, name: "Reload" }).click();
  await read;
  await expect(block(page)).toBeVisible();
});

test("the first load that fails still shows the whole error screen", async ({ page }) => {
  const server = await start(page);
  const session = "/api/auth/get-session";
  server.reads = (route) => new URL(route.request().url()).pathname === session ? route.fallback() : status(503)(route);
  await page.goto(week);
  await expect(errorScreen(page)).toBeVisible();
  await expect(news(page)).toHaveCount(0);
  server.reads = undefined;
  await page.getByRole("button", { exact: true, name: "Try again" }).click();
  await expect(block(page)).toBeVisible();
});
