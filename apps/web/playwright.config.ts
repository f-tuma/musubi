import { defineConfig, devices } from "@playwright/test";

// A dev server bound to ::1 only (pnpm dev's default on some hosts) is reached by
// PLAYWRIGHT_ORIGIN="http://[::1]:3000" instead of a second config.
const origin = process.env.PLAYWRIGHT_ORIGIN ?? "http://127.0.0.1:3000";

export default defineConfig({
  expect: {
    // Room for a shared runner. Loading the app is not measured here: the
    // navigation waits for it (e2e/external-brand.ts).
    timeout: process.env.CI ? 10_000 : 5_000,
  },
  fullyParallel: true,
  globalSetup: "./e2e/warm-server.ts",
  outputDir: "test-results",
  reporter: "list",
  retries: 0,
  testDir: "./e2e",
  use: {
    baseURL: origin,
    // Same reason as the unit suites: the browser gets one timezone and locale
    // regardless of the machine, and it is one that observes daylight saving.
    locale: "en-GB",
    timezoneId: "Europe/Prague",
    screenshot: "only-on-failure",
    trace: "retain-on-failure",
  },
  webServer: {
    command: "pnpm dev --host 127.0.0.1",
    reuseExistingServer: true,
    // A limit for a server that hangs: a cold one takes seconds, and over a
    // minute on a machine without a free core.
    timeout: 120_000,
    // A real page, not /healthz: that route answers before Vite has finished
    // optimizing client deps, so tests would start against a server that still
    // 504s the client entry ("Outdated Optimize Dep").
    url: `${origin}/login`,
  },
  projects: [
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chrome"],
        launchOptions: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
          ? {
              executablePath:
                process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
            }
          : undefined,
      },
    },
  ],
});
