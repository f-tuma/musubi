import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// The gateway lists the web client's routes instead of catching everything,
// because `/` belongs to an optional marketing site. That list is a second
// place to edit when a route is added, and forgetting it fails silently: the
// new page reaches the marketing site and 404s there, in production only.
const here = path.dirname(fileURLToPath(import.meta.url));
const ROUTES_DIR = path.join(here, "../routes");
const CADDYFILE = path.join(here, "../../../../ops/gateway/Caddyfile");
const DEV_COMPOSE = path.join(here, "../../../../docker-compose.dokploy.dev.yml");
const COMPOSE_FILES = ["docker-compose.yml", "docker-compose.dokploy.yml", "docker-compose.dokploy.dev.yml"]
  .map((name) => path.join(here, "../../../..", name));

const WEB_MATCHER = /@webclient path ([^\n]+)\n\s*handle @webclient \{\n\s*reverse_proxy \{env\.WEB_UPSTREAM\}/;

// TanStack file routes that produce no URL of their own.
const NOT_A_ROUTE = new Set(["__root", "index"]);

// Routes the apex is welcome to answer instead. `/favicon.ico` exists here only
// to return 204, which is worse than the icon a marketing site serves.
const APEX_MAY_OWN = new Set(["favicon.ico"]);

/** First URL segment of a TanStack file route: `e.$token.tsx` → `e`. */
function firstSegment(entry: string) {
  const name = entry.replace(/\.(tsx|ts)$/, "");
  // `[.]` escapes a literal dot, so hide it before splitting on the separator.
  const [first] = name.replaceAll("[.]", "\0").split(".");
  return first.replaceAll("\0", ".");
}

function claimedSegments() {
  const segments = new Set<string>();
  for (const entry of readdirSync(ROUTES_DIR, { withFileTypes: true })) {
    const name = entry.name;
    // A leading `-` marks a file the router ignores; the rest are co-located
    // styles and tests.
    if (name.startsWith("-") || name.endsWith(".css")) continue;
    if (!entry.isDirectory() && !/\.(tsx|ts)$/.test(name)) continue;
    const segment = entry.isDirectory() ? name : firstSegment(name);
    if (NOT_A_ROUTE.has(segment) || APEX_MAY_OWN.has(segment)) continue;
    segments.add(segment);
  }
  return [...segments].sort();
}

function gatewayPaths() {
  const matched = WEB_MATCHER.exec(readFileSync(CADDYFILE, "utf8"));
  if (!matched) throw new Error("no web-client handle block in the Caddyfile");
  return matched[1].trim().split(/\s+/);
}

describe("gateway routes", () => {
  it("routes every web client route away from the marketing upstream", () => {
    const paths = gatewayPaths();
    // A wildcard covers `/x`, `/x/` and everything under it; an exact matcher
    // covers only the string it is, so it has to be spelled both ways or a
    // stray trailing slash leaves the app.
    const uncovered = claimedSegments().filter(
      (segment) =>
        !paths.includes(`/${segment}/*`) &&
        !(paths.includes(`/${segment}`) && paths.includes(`/${segment}/`)),
    );

    expect(uncovered).toEqual([]);
  });

  it("keeps the apex on the marketing upstream", () => {
    expect(gatewayPaths()).not.toContain("/");
    expect(readFileSync(CADDYFILE, "utf8")).toContain(
      "reverse_proxy {env.MARKETING_UPSTREAM}",
    );
  });

  it("resolves replaced containers through Docker DNS at request time", () => {
    const caddyfile = readFileSync(CADDYFILE, "utf8");
    expect(caddyfile).toContain("reverse_proxy {env.API_UPSTREAM}");
    expect(caddyfile).toContain("reverse_proxy {env.WEB_UPSTREAM}");
    expect(caddyfile).not.toMatch(/\{\$(?:API|WEB|MARKETING)_UPSTREAM/);
  });

  it("sends the development apex to the app when no marketing site exists", () => {
    expect(readFileSync(DEV_COMPOSE, "utf8")).toContain(
      "MARKETING_UPSTREAM: musubi-web-internal:3000",
    );
  });

  it("routes both public mobile associations to the API", () => {
    const source = readFileSync(CADDYFILE, "utf8");
    for (const route of ["apple-app-site-association", "assetlinks.json"])
      expect(source).toContain(`handle /.well-known/${route} {\n\t\treverse_proxy {env.API_UPSTREAM}`);
  });

  it("keeps the app, sign-in and invitation links out of search indexes, and only those", () => {
    const source = readFileSync(CADDYFILE, "utf8");
    const noindex = 'header X-Robots-Tag "noindex, nofollow"';
    const block = (start: string) => {
      const from = source.indexOf(start);
      expect(from).toBeGreaterThan(-1);
      return source.slice(from, source.indexOf("\n\t}", from));
    };
    for (const start of [
      "handle @webclient {",
      "handle /app/sw.js {",
      // Also where the API answers, for what Caddy says when the API is down.
      "handle @stream {",
      "handle /api/* {",
      "handle /reset-password {",
      "handle /delete-account {",
      "handle /email-verified {",
    ])
      expect(block(start), start).toContain(noindex);
    // The marketing site decides its own indexing, page by page.
    const marketing = source.slice(source.lastIndexOf("\thandle {"));
    expect(marketing).toContain("reverse_proxy {env.MARKETING_UPSTREAM}");
    expect(marketing).not.toContain("X-Robots-Tag");
    // Not in the site-wide header block either, which the marketing site shares.
    expect(block("\theader {")).not.toContain("X-Robots-Tag");
  });

  it("keeps the mutable worker outside upstream asset cache policy", () => {
    const source = readFileSync(CADDYFILE, "utf8");
    const worker = source.indexOf("handle /app/sw.js {");
    expect(worker).toBeGreaterThan(-1);
    expect(worker).toBeLessThan(source.indexOf("@webclient path"));
    expect(source).toContain('header_down Cache-Control "no-store, no-cache, must-revalidate"');
    expect(source).toContain('header_down CDN-Cache-Control "no-store"');
    expect(source).toContain('header_down Cloudflare-CDN-Cache-Control "no-store"');
  });

  it("takes the client from a CDN header only for requests from the CDN's ranges", () => {
    const source = readFileSync(CADDYFILE, "utf8");
    // Strict: the client is the first address from the right that is not a
    // trusted proxy, so an entry a client wrote never becomes it.
    expect(source).toContain("trusted_proxies static {$GATEWAY_TRUSTED_PROXIES}\n\t\ttrusted_proxies_strict");
    // Both conditions in one matcher: the ranges and the header.
    expect(source).toContain(
      "@cdn {\n\t\tclient_ip {$GATEWAY_CDN_RANGES}\n\t\theader {$GATEWAY_CDN_CLIENT_HEADER:X-Forwarded-For} *\n\t}\n" +
        "\trequest_header @cdn X-Forwarded-For {header.{$GATEWAY_CDN_CLIENT_HEADER:X-Forwarded-For}}",
    );
    expect(source.match(/request_header @cdn/g)).toHaveLength(1);
  });

  it("starts the gateway from lists separated by commas or spaces", () => {
    for (const file of COMPOSE_FILES) {
      const compose = readFileSync(file, "utf8");
      // An empty header would make Caddy refuse the matcher and the site go down.
      expect(compose, file).toContain("GATEWAY_CDN_CLIENT_HEADER: ${GATEWAY_CDN_CLIENT_HEADER:-X-Forwarded-For}");
      const command = /- >-\n\s+(export GATEWAY_TRUSTED_PROXIES=[^\n]+)\n\s+([^\n]+)\n\s+(&& exec caddy run [^\n]+)/.exec(compose);
      expect(command, file).not.toBeNull();
      const [, first, second, start] = command!;
      expect(start).toBe("&& exec caddy run --config /etc/caddy/Caddyfile --adapter caddyfile");
      // Run the same shell words, with Compose's $$ unescaped, and print what Caddy would read.
      const script = `${first} ${second}`.replaceAll("$$", "$") + ' && printf "%s|%s" "$GATEWAY_TRUSTED_PROXIES" "$GATEWAY_CDN_RANGES"';
      const env = { PATH: process.env.PATH, GATEWAY_TRUSTED_PROXIES: "10.0.1.7/32,10.0.1.8", GATEWAY_CDN_RANGES: "104.16.0.0/13, 2400:cb00::/32" };
      expect(execFileSync("sh", ["-c", script], { env, encoding: "utf8" }), file).toBe("10.0.1.7/32 10.0.1.8|104.16.0.0/13  2400:cb00::/32");
    }
  });
});
