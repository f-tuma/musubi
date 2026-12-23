import { chromium, type FullConfig } from "@playwright/test";
import { installExternalBrandFixture } from "./external-brand";

/**
 * Opens the calendar once before any test. A fresh dev server compiles the whole
 * app on its first page load, which would otherwise use up the time of whichever
 * tests happen to run first.
 */
export default async function warmServer(config: FullConfig) {
  const { baseURL, launchOptions } = config.projects[0]!.use;
  const browser = await chromium.launch(launchOptions);
  try {
    const context = await browser.newContext({ baseURL });
    await installExternalBrandFixture(context);
    const page = await context.newPage();
    page.setDefaultTimeout(120_000);
    await page.goto("/app/p/warm-up/month");
  } finally {
    await browser.close();
  }
}
