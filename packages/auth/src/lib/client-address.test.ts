import assert from "node:assert/strict";
import { betterAuth } from "better-auth";
import { CLIENT_ADDRESS_HEADER, clientAddressOptions } from "./client-address";

// Better Auth's own limiter, with the options auth.ts passes, counts per
// CLIENT_ADDRESS_HEADER and ignores X-Forwarded-For, which the API does not
// vouch for: every request through one proxy carries that proxy's address there.
async function main() {
  const auth = betterAuth({
    baseURL: "https://musubi.example.com",
    secret: "0123456789abcdef0123456789abcdef",
    advanced: { ipAddress: clientAddressOptions },
    rateLimit: { enabled: true, window: 60, max: 1 },
  });
  const status = async (client: string, forwardedFor: string) => (await auth.handler(new Request(
    "https://musubi.example.com/api/auth/ok",
    { headers: { [CLIENT_ADDRESS_HEADER]: client, "x-forwarded-for": forwardedFor } },
  ))).status;
  assert.equal(await status("198.51.100.7", "10.0.1.2"), 200);
  assert.equal(await status("198.51.100.7", "203.0.113.99"), 429, "another X-Forwarded-For is the same client");
  assert.equal(await status("198.51.100.8", "10.0.1.2"), 200, "one proxy's address is not one client");

  process.env.DATABASE_URL ??= "postgres://user:pass@localhost:5432/test";
  process.env.ENVIRONMENT ??= "dev";
  process.env.BETTER_AUTH_URL ??= "http://localhost:7531";
  const { auth: musubi } = await import("./auth");
  assert.equal(musubi.options.advanced?.ipAddress, clientAddressOptions, "the server's auth reads the same header");
  console.log("client address in Better Auth: OK");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
