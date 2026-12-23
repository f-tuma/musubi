import { mock } from "node:test";
import { installHostFixture } from "./host-fixture-env.mjs";

type ConfigModule = typeof import("@musubi/config");
type Log = (...args: unknown[]) => void;

/**
 * Replaces @musubi/config for modules imported afterwards by the real module with
 * another logger and other API flags, so an export added there is here too. The
 * real module runs on the host fixture's environment and reads no .env. Returns
 * the API settings that the modules see; a scenario may change them.
 */
export async function mockConfig(log: Log, apiFlags: Partial<ConfigModule["config"]["api"]> = {}) {
  await installHostFixture();
  const url = new URL("../../../../../packages/config/src/index.ts", import.meta.url);
  const real = await import(url.href) as ConfigModule;
  const api = { ...real.config.api, ...apiFlags };
  mock.module(url, { namedExports: { ...real, config: { ...real.config, api },
    logger: { info: log, warn: log, error: log, debug: log } } });
  return api;
}
