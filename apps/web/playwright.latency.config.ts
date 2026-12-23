import { defineConfig } from "@playwright/test";
import base from "./playwright.config";

// Measures how long a change takes to show, against an already running
// production build. It reports numbers and asserts nothing about them except
// that no frame went back to the old value, so it is run by hand and alone.
export default defineConfig({
  ...base,
  fullyParallel: false,
  retries: 0,
  testDir: "./production-e2e",
  testMatch: "write-latency.spec.ts",
  timeout: 300_000,
  use: {
    ...base.use,
    baseURL: process.env.PLAYWRIGHT_ORIGIN ?? "http://127.0.0.1:4330",
    screenshot: "off",
    trace: "off",
  },
  webServer: undefined,
  workers: 1,
});
