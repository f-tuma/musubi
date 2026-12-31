import { register } from "node:module";

/**
 * Loads this repository's TypeScript as ES modules, so `mock.module` replaces
 * a port in the whole graph. The packages have no `"type"`, and Node dropped
 * the flag that set it for them. Import it after tsx: the last hook runs first.
 */
export async function resolve(specifier, context, nextResolve) {
  const resolved = await nextResolve(specifier, context);
  const { pathname } = URL.canParse(resolved.url) ? new URL(resolved.url) : { pathname: "" };
  return pathname.endsWith(".ts") && !pathname.includes("/node_modules/") ? { ...resolved, format: "module" } : resolved;
}

if (!import.meta.url.includes("?hooks")) register(`${import.meta.url}?hooks`);
