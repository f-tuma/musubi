import type { Page } from "@playwright/test";
import { standsStill } from "../src/tests/settled";
import { expect, test } from "./external-brand";

/** A layer that opens for a minute, so that only the test ends its animation. */
async function openLayer(page: Page) {
  await page.setContent("<main><p>Content</p></main>");
  await page.evaluate(() => {
    document.querySelector("main")!.animate({ opacity: [0, 1] }, { duration: 60_000, id: "first" });
  });
  return page.locator("p").elementHandle();
}

/** The page answers in order: a wait that ended is known by the time a later call returns. */
function startWait(page: Page, wait: () => Promise<void>) {
  let done = false;
  const waiting = wait().then(() => { done = true; });
  // A failure is reported where the test awaits the wait.
  waiting.catch(() => undefined);
  return {
    waiting,
    /** Two frames give the wait every chance to end too early. */
    async done() {
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      return done;
    },
  };
}

for (const scope of ["an element", "the page"] as const) {
  test(`the wait for ${scope} goes on with the animation that replaces a canceled one`, async ({ page }) => {
    const element = await openLayer(page);
    const wait = startWait(page, () => page.evaluate(standsStill, scope === "an element" ? element : null));
    expect(await wait.done()).toBe(false);

    for (const id of ["second", "third"]) {
      await page.evaluate((id) => {
        const [running] = document.getAnimations();
        document.querySelector("main")!.animate({ opacity: [0, 1] }, { duration: 60_000, id });
        running.cancel();
      }, id);
      expect(await wait.done()).toBe(false);
    }

    expect(await page.evaluate(() => document.getAnimations().map(({ id }) => id))).toEqual(["third"]);
    await page.evaluate(() => document.getAnimations()[0].finish());
    await wait.waiting;
  });
}

test("the wait ends when a canceled animation has no successor and a finished one still holds its last frame", async ({ page }) => {
  await openLayer(page);
  await page.evaluate(() => {
    document.querySelector("p")!.animate({ opacity: [0, 1] }, { duration: 1, fill: "forwards" }).finish();
  });
  const wait = startWait(page, () => page.evaluate(standsStill, null));
  expect(await wait.done()).toBe(false);
  await page.evaluate(() => document.getAnimations().find(({ id }) => id === "first")!.cancel());
  await wait.waiting;
});

test("the wait passes on every other error", async ({ page }) => {
  await openLayer(page);
  await page.evaluate(() => {
    const [animation] = document.getAnimations();
    Object.defineProperty(animation, "finished", { value: Promise.reject(new DOMException("Broken", "InvalidStateError")) });
    animation.finished.catch(() => undefined);
  });
  await expect(page.evaluate(standsStill, null)).rejects.toThrow("Broken");
});
