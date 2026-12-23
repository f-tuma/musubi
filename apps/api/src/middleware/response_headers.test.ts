import assert from "node:assert/strict";
import { once } from "node:events";
import express from "express";
import { middlewareResponseHeaders } from "./response_headers";

// A real Express app on a real socket: the headers are asserted as a client
// receives them, on a hand-off page address, on an API route and on an address
// nothing answers.
async function main() {
  const app = express();
  app.use(middlewareResponseHeaders);
  app.get("/invite/:token", (_req, res) => res.type("html").send("<!doctype html>"));
  app.get("/api/v1/server", (_req, res) => res.json({}));

  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;

  try {
    for (const path of ["/invite/abc", "/api/v1/server", "/no-such-address?token=abc"]) {
      const response = await fetch(origin + path);
      await response.arrayBuffer();
      assert.equal(response.headers.get("x-robots-tag"), "noindex, nofollow", path);
      assert.equal(response.headers.get("referrer-policy"), "no-referrer", path);
      assert.equal(response.headers.get("x-content-type-options"), "nosniff", path);
      assert.equal(response.headers.get("x-frame-options"), "DENY", path);
      // Express's own 404 page replaces the CSP with a stricter one.
      if (response.status !== 404) {
        assert.equal(response.headers.get("content-security-policy"), "frame-ancestors 'none'", path);
      }
    }
  } finally {
    server.close();
    await once(server, "close");
  }
  console.log("response headers self-check: OK");
}

void main().catch((error) => {
  console.error(error);
  process.exit(1);
});
