import type { Page } from "@playwright/test";
import { expect, test } from "../e2e/external-brand";
import { answer, calendarID, pageID, report, SAMPLES, slowServer, stopWatch, userID, watch, type Sample } from "./latency";

const stamp = "2026-07-06T06:00:00.000Z";

type FixtureEvent = ReturnType<typeof event>;

function event(id: string, day: number, hour: number) {
  const at = (h: number) => `2026-07-${String(day).padStart(2, "0")}T${String(h).padStart(2, "0")}:00:00.000Z`;
  return { id, title: id, start: at(hour), end: at(hour + 1), revision: 1, calendars: [calendarID], originCalendarID: calendarID, creatorID: userID, color: "#b3492f", isAllDay: false, isCanceled: false, hasAttendees: false, organizer: "latency@example.invalid", recurrence: null };
}

/** How an event block looks; runs in the page. */
function look(id: string) {
  const block = [...document.querySelectorAll<HTMLElement>(`[data-time-event="${id}"]`)].find(item => !item.hasAttribute("data-ghost"));
  if (!block) return null;
  return {
    busy: block.hasAttribute("data-pending") || block.hasAttribute("data-dragging"),
    key: `${block.closest<HTMLElement>("[data-time-grid-column]")?.dataset.timeGridColumn} ${block.style.getPropertyValue("--event-top")} ${block.querySelector("[data-event-title]")?.textContent}`,
  };
}

/** The same for a new event, which is known by its title. */
function lookByTitle(title: string) {
  const block = [...document.querySelectorAll<HTMLElement>("[data-time-event]")].find(item => item.querySelector("[data-event-title]")?.textContent === title);
  return block ? { busy: block.hasAttribute("data-pending"), key: title } : null;
}

async function open(page: Page, initial: FixtureEvent[]) {
  const events = new Map(initial.map(item => [item.id, item]));
  await slowServer(page);
  await page.route(/\/api\/v1\/events(?:\?.*)?$/, route => {
    const method = route.request().method();
    if (method === "GET") return answer(route, { events: [...events.values()], deletedIds: [], serverTime: stamp });
    if (method === "POST") {
      const added = { ...route.request().postDataJSON() as FixtureEvent, revision: 1 };
      events.set(added.id, added);
      return answer(route, added, 201);
    }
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
  await page.goto(`/app/p/${pageID}/week?date=2026-07-08`);
  await expect(page.locator(`[data-time-event="${initial[0]!.id}"]`)).toBeVisible();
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
    await watch(page, "edited", "click", look);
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
    await watch(page, "dragged", "pointerup", look);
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
    await watch(page, "nudged", "keydown", look);
    const done = refetched(page);
    await page.keyboard.press(index % 2 ? "Alt+ArrowUp" : "Alt+ArrowDown");
    await done;
    samples.push(await stopWatch(page));
  }
  report("keyboard move", samples);
});

test("create: from Create to the first frame with the new event", async ({ page }) => {
  await open(page, [event("present", 8, 9)]);
  const samples: Sample[] = [];
  for (let index = 0; index < SAMPLES; index++) {
    await page.getByRole("button", { name: "Create event, meeting or task" }).click();
    await page.getByRole("menuitem", { name: "Event" }).click();
    await page.getByRole("textbox", { name: "Event title" }).fill(`New ${index}`);
    await watch(page, `New ${index}`, "click", lookByTitle);
    const done = refetched(page);
    await page.getByRole("dialog", { name: "Create event" }).getByRole("button", { exact: true, name: "Create" }).click();
    await done;
    samples.push(await stopWatch(page));
    await expect(page.getByRole("dialog", { name: "Create event" })).toHaveCount(0);
  }
  report("create", samples);
});

test("delete: from confirming to the first frame without the event", async ({ page }) => {
  const events = Array.from({ length: SAMPLES }, (_, index) => event(`removed-${index}`, 6 + (index % 5), 6 + 2 * Math.floor(index / 5)));
  await open(page, events);
  const samples: Sample[] = [];
  for (const { id } of events) {
    await page.locator(`[data-time-event="${id}"]`).click();
    await page.getByRole("button", { name: "More event actions" }).click();
    await page.getByRole("menuitem", { name: "Delete" }).click();
    await watch(page, id, "click", look);
    const done = refetched(page);
    await page.getByRole("button", { name: "Delete", exact: true }).click();
    await done;
    samples.push(await stopWatch(page));
  }
  report("delete", samples);
});
