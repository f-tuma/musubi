import type { Page } from "@playwright/test";
import { expect, test } from "../e2e/external-brand";
import { answer, calendarID, pageID, report, SAMPLES, slowServer, stopWatch, userID, watch, type Sample } from "./latency";

type FixtureTask = ReturnType<typeof task>;

function task(id: string, title: string) {
  return { id, title, calendarID, calendarIDs: [calendarID], originCalendarID: calendarID, creatorID: userID, revision: 1, sequence: 0, status: "needs-action", percentComplete: 0, priority: 0, isAllDay: false, capabilities: { delete: true, edit: true, fork: false, link: false, unlinkCalendarIDs: [] } };
}

/** How the task with this word in its title looks, on the board or in the list; runs in the page. */
function look(word: string) {
  const rows = [...document.querySelectorAll<HTMLElement>('section[aria-label="Tasks"] li:not([data-drop-placeholder])')];
  const row = rows.find(item => item.textContent?.includes(word));
  if (!row) return null;
  return {
    busy: row.ariaBusy === "true" || row.hasAttribute("data-dragging") || row.querySelector("button:disabled") !== null,
    key: `${row.closest("section")?.getAttribute("aria-label")} ${row.textContent}`,
  };
}

async function open(page: Page, layout: "Kanban" | "List", initial: FixtureTask[]) {
  const tasks = new Map(initial.map(item => [item.id, item]));
  await slowServer(page);
  await page.route("**/api/v1/tasks", route => answer(route, { tasks: [...tasks.values()].sort((one, other) => (one.id < other.id ? -1 : 1)) }));
  await page.route(/\/api\/v1\/task-mutations(?:\/[^/]+)?$/, route => {
    const request = route.request();
    const body = request.postDataJSON() as Partial<FixtureTask> & { patch?: Partial<FixtureTask> };
    if (request.method() === "POST") {
      const saved = { ...task(body.id!, body.title!), ...body };
      tasks.set(saved.id, saved);
      return answer(route, { localCommitted: true, task: saved }, 201);
    }
    const current = tasks.get(new URL(request.url()).pathname.split("/").at(-1)!)!;
    const revision = current.revision + 1;
    if (request.method() === "DELETE") {
      tasks.delete(current.id);
      return answer(route, { id: current.id, localCommitted: true, removed: true, revision, task: null });
    }
    const saved = { ...current, ...body.patch, revision };
    tasks.set(saved.id, saved);
    return answer(route, { localCommitted: true, task: saved });
  });
  await page.goto(`/app/p/${pageID}/tasks`);
  await page.getByRole("radio", { name: layout }).or(page.getByRole("button", { exact: true, name: layout })).first().click();
  await expect(page.getByText(initial[0]!.title, { exact: true })).toBeVisible();
}

/** The refetch that follows a write is the last thing that can repaint it. */
const refetched = (page: Page) =>
  page.waitForResponse(response => response.request().method() === "GET" && response.url().endsWith("/api/v1/tasks"));

test("task status: from choosing it to the first frame with the task in its new group", async ({ page }) => {
  await open(page, "List", [task("a", "Checklist")]);
  const samples: Sample[] = [];
  for (let index = 0; index < SAMPLES; index++) {
    await page.getByRole("combobox", { name: "Status of Checklist" }).click();
    await watch(page, "Checklist", "pointerup", look);
    const done = refetched(page);
    await page.getByRole("option", { name: index % 2 ? "Needs action" : "In progress" }).click();
    await done;
    samples.push(await stopWatch(page));
  }
  report("task status", samples);
});

test("task board: from release to the card in its new column", async ({ page }) => {
  await open(page, "Kanban", [task("a", "Checklist")]);
  const samples: Sample[] = [];
  for (let index = 0; index < SAMPLES; index++) {
    // Hovering waits for the card to come to rest.
    await page.getByRole("button", { name: /^Drag Checklist/ }).hover();
    const to = (await page.getByRole("region", { name: index % 2 ? "Needs action tasks" : "In progress tasks" }).boundingBox())!;
    await page.mouse.down();
    await page.mouse.move(to.x + to.width / 2, to.y + 200, { steps: 6 });
    await watch(page, "Checklist", "pointerup", look);
    const done = refetched(page);
    await page.mouse.up();
    await done;
    samples.push(await stopWatch(page));
  }
  report("task board", samples);
});

test("task edit: from Save to the first frame with the new title", async ({ page }) => {
  await open(page, "Kanban", [task("a", "Checklist")]);
  const samples: Sample[] = [];
  let title = "Checklist";
  for (let index = 0; index < SAMPLES; index++) {
    await page.getByRole("button", { exact: true, name: title }).click();
    await page.getByRole("button", { exact: true, name: "Edit" }).click();
    title = `Version ${index} Checklist`;
    await page.getByRole("textbox", { name: "Title" }).fill(title);
    await watch(page, "Checklist", "click", look);
    const done = refetched(page);
    await page.getByRole("button", { name: "Save task" }).click();
    await done;
    samples.push(await stopWatch(page));
    await expect(page.getByRole("dialog", { name: title })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toBeHidden();
  }
  report("task edit", samples);
});

test("task create: from Save to the first frame with the new task", async ({ page }) => {
  await open(page, "Kanban", [task("a", "Checklist")]);
  const samples: Sample[] = [];
  for (let index = 0; index < SAMPLES; index++) {
    await page.getByRole("button", { name: "Add task" }).nth(1).click();
    await page.getByRole("textbox", { name: "Title" }).fill(`New${index}x`);
    await watch(page, `New${index}x`, "click", look);
    const done = refetched(page);
    await page.getByRole("button", { name: "Save task" }).click();
    await done;
    samples.push(await stopWatch(page));
    await expect(page.getByRole("textbox", { name: "Title" })).toBeHidden();
  }
  report("task create", samples);
});

test("task delete: from Delete to the first frame without the task", async ({ page }) => {
  const tasks = Array.from({ length: SAMPLES }, (_, index) => task(`t${String(index).padStart(2, "0")}`, `Old${index}x`));
  await open(page, "Kanban", tasks);
  const samples: Sample[] = [];
  for (const { title } of tasks) {
    await page.getByRole("button", { exact: true, name: title }).click();
    await page.getByRole("button", { exact: true, name: "Edit" }).click();
    await watch(page, title, "click", look);
    const done = refetched(page);
    await page.getByRole("button", { exact: true, name: "Delete" }).click();
    await done;
    samples.push(await stopWatch(page));
  }
  report("task delete", samples);
});
