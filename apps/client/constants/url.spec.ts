import { afterEach, expect, it, vi } from "vitest";

afterEach(() => { vi.unstubAllGlobals(); vi.resetModules(); });

it.each([[true, "http://localhost:7531"], [false, "https://musubi.pro"]])("with __DEV__ %s starts at %s", async (dev, url) => {
  vi.stubGlobal("__DEV__", dev);
  vi.resetModules();
  expect((await import("./url")).defaultUrl).toBe(url);
});
