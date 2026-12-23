import { readFileSync } from "node:fs";
import { test as base, expect, type BrowserContext, type Page, type Route, type TestInfo } from "@playwright/test";
import { BRAND_ASSETS } from "../src/brand";

// BrandMark masks its arms with two images from the external brand host. Tests
// must not depend on that host answering, so these exact two URLs are served
// from the arm geometry that BrandMark itself renders before the images load.
// Any other request to the host fails the test instead of reaching upstream.
const BRAND_HOST = "https://vardum.com/**";

function armPaths(): Record<"inkPath" | "accentPath", string> {
  const source = readFileSync(new URL("../src/components/BrandMark.tsx", import.meta.url), "utf8");
  const found: Partial<Record<"inkPath" | "accentPath", string[]>> = {};
  for (const match of source.matchAll(/const (inkPath|accentPath) = "([^"]+)";/g)) {
    (found[match[1] as "inkPath" | "accentPath"] ??= []).push(match[2]);
  }
  if (found.inkPath?.length !== 1 || found.accentPath?.length !== 1) {
    throw new Error(`BrandMark.tsx must define inkPath and accentPath exactly once each; found ${JSON.stringify(found)}`);
  }
  return { inkPath: found.inkPath[0], accentPath: found.accentPath[0] };
}

const arms = armPaths();
const markSvg = (path: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48" viewBox="0 0 48 48"><path d="${path}"/></svg>`;
const served = new Map<string, string>([
  [BRAND_ASSETS.logoInk, markSvg(arms.inkPath)],
  [BRAND_ASSETS.logoAccent, markSvg(arms.accentPath)],
]);

type RouteRecord = { url: string; method: string; action: "fulfilled" | "aborted"; count: number };

export type ExternalBrandFixture = {
  /**
   * Attaches the route record and the app's start times, then fails on any
   * request outside the two known marks, on any page of the context that Vite
   * reloaded and on a start over the budget.
   */
  finish(testInfo: TestInfo, name?: string): Promise<void>;
};

export type AppStartOptions = {
  /** Longest time from a `goto` or `reload` to the hydrated app; null for no limit. */
  appStartBudgetMs: number | null;
};

type AppStart = { url: string; ms: number };

export async function installExternalBrandFixture(
  context: BrowserContext,
  { appStartBudgetMs }: AppStartOptions = { appStartBudgetMs: null },
): Promise<ExternalBrandFixture> {
  const expectNoReload = watchViteReloads(context);
  const starts: AppStart[] = [];
  context.on("page", (page) => finishNavigationWhenHydrated(page, starts));
  const records = new Map<string, RouteRecord>();
  const unexpected: string[] = [];
  const record = (url: string, method: string, action: RouteRecord["action"]) => {
    const key = `${action} ${method} ${url}`;
    const entry = records.get(key) ?? { url, method, action, count: 0 };
    entry.count++;
    records.set(key, entry);
  };

  await context.route(BRAND_HOST, async (route: Route) => {
    const request = route.request();
    const body = request.method() === "GET" ? served.get(request.url()) : undefined;
    if (body === undefined) {
      unexpected.push(`${request.method()} ${request.url()}`);
      record(request.url(), request.method(), "aborted");
      await route.abort("blockedbyclient");
      return;
    }
    record(request.url(), request.method(), "fulfilled");
    await route.fulfill({ status: 200, contentType: "image/svg+xml", body });
  });

  return {
    async finish(testInfo, name = "external-brand-routes") {
      await testInfo.attach(name, {
        body: JSON.stringify({ routes: [...records.values()], unexpected }, null, 2),
        contentType: "application/json",
      });
      await testInfo.attach(`${name}-app-start`, {
        body: JSON.stringify({ budgetMs: appStartBudgetMs, starts }, null, 2),
        contentType: "application/json",
      });
      if (appStartBudgetMs !== null) {
        for (const { url, ms } of starts) console.log(`App start ${ms} ms, budget ${appStartBudgetMs} ms: ${url}`);
      }
      expect(unexpected, "requests to the external brand host outside the served marks").toEqual([]);
      expectNoReload();
      if (appStartBudgetMs !== null) {
        expect(starts.filter(({ ms }) => ms > appStartBudgetMs), `app starts over the budget of ${appStartBudgetMs} ms`).toEqual([]);
      }
    },
  };
}

function isFullReload(payload: string) {
  try {
    return (JSON.parse(payload) as { type?: unknown } | null)?.type === "full-reload";
  } catch {
    // The app's own sockets may carry text; every message of Vite's is JSON.
    return false;
  }
}

/**
 * Fails a test whose page Vite reloaded. A dependency missing from the startup
 * prebundle reloads every open page, which breaks whichever test is running.
 */
function watchViteReloads(context: BrowserContext) {
  const reloads: string[] = [];
  context.on("page", (page) =>
    page.on("websocket", (socket) =>
      socket.on("framereceived", ({ payload }) => {
        if (isFullReload(String(payload))) reloads.push(page.url());
      }),
    ),
  );
  return () =>
    expect(reloads, "Vite reloaded the page during the test; prebundle the dependency its log names in optimizeDeps").toEqual([]);
}

/**
 * `goto` and `reload` resolve once the app runs, not at the `load` event. That
 * event only covers the server-rendered page: the dev server's client entry
 * then imports hundreds of modules, which on a busy machine outlasts the
 * timeout of the first assertion. Loading is part of the navigation, so the
 * test's own timeout bounds it, and `appStartBudgetMs` where it is set. A start
 * that never finishes is recorded with the time it was given.
 */
function finishNavigationWhenHydrated(page: Page, starts: AppStart[]) {
  // TanStack Start's inline bootstrap, deleted once the matched routes are loaded.
  const hydrated = () => page.waitForFunction(() => !("$_TSR" in window));
  const goto = page.goto.bind(page);
  const reload = page.reload.bind(page);
  const measured = async <T>(navigate: () => Promise<T>) => {
    const began = performance.now();
    try {
      const response = await navigate();
      await hydrated();
      return response;
    } finally {
      starts.push({ url: page.url(), ms: Math.round(performance.now() - began) });
    }
  };
  page.goto = (...args) => measured(() => goto(...args));
  page.reload = (...args) => measured(() => reload(...args));
}

export const test = base.extend<AppStartOptions & { externalBrand: ExternalBrandFixture }>({
  appStartBudgetMs: [null, { option: true }],
  externalBrand: [
    async ({ context, appStartBudgetMs }, use, testInfo) => {
      const fixture = await installExternalBrandFixture(context, { appStartBudgetMs });
      await use(fixture);
      await fixture.finish(testInfo);
    },
    { auto: true },
  ],
});

export { expect };
