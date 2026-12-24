import assert from "node:assert/strict";
import type { NextFunction, Request, Response } from "express";
import { clientKey, rateLimit } from "./rate_limit";

// One client is an IPv4 address or an IPv6 /64, as Better Auth counts it.
assert.equal(clientKey("198.51.100.7"), "198.51.100.7");
assert.equal(clientKey("::ffff:198.51.100.7"), "198.51.100.7");
for (const ip of ["2001:db8:1:2::1", "2001:db8:1:2::2", "2001:DB8:1:2:ffff:ffff:ffff:ffff", "2001:0db8:0001:0002:0:0:0:3"]) {
  assert.equal(clientKey(ip), "2001:0db8:0001:0002::/64", ip);
}
assert.equal(clientKey("2001:db8::1"), "2001:0db8:0000:0000::/64");
assert.equal(clientKey("::1"), "0000:0000:0000:0000::/64");
assert.equal(clientKey("64:ff9b::198.51.100.7"), "0064:ff9b:0000:0000::/64");
assert.notEqual(clientKey("2001:db8:1:3::1"), clientKey("2001:db8:1:2::1"));

// The limiter counts addresses of one /64 together and other /64s apart.
const limit = rateLimit(2, 60_000);
const status = (ip: string) => {
  let code = 200;
  const res = { status(value: number) { code = value; return { json() {} }; } } as unknown as Response;
  limit({ ip } as Request, res, (() => {}) as NextFunction);
  return code;
};
assert.deepEqual(["2001:db8:1:2::1", "2001:db8:1:2::2", "2001:db8:1:2::3"].map(status), [200, 200, 429]);
assert.equal(status("2001:db8:1:3::1"), 200);
assert.deepEqual(["198.51.100.7", "198.51.100.7", "198.51.100.8"].map(status), [200, 200, 200]);

console.log("rate limit client key self-check: OK");
