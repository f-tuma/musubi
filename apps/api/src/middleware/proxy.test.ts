import assert from "node:assert/strict";
import type { IncomingHttpHeaders } from "node:http";
import express, { type Request } from "express";
import { CLIENT_ADDRESS_HEADER } from "@musubi/auth/client-address";
import { nameClientAddress, trustProxies } from "./proxy";

// Cloudflare's published ranges, as an operator would put them in TRUSTED_PROXIES.
const CLOUDFLARE = ["173.245.48.0/20", "104.16.0.0/13", "2400:cb00::/32"];

function appTrusting(publicProxies: string[]) {
	const app = express();
	trustProxies(app, publicProxies);
	return app;
}

/**
 * The address the API's limits and Better Auth key on, for a request whose
 * socket peer is `peer` (Better Auth reads CLIENT_ADDRESS_HEADER only:
 * packages/auth/src/lib/client-address.test.ts).
 */
function clientAddress(app: express.Express, peer: string, headers: IncomingHttpHeaders) {
	const req = Object.create(app.request) as Request & { app: express.Express };
	Object.assign(req, { app, headers: { ...headers }, socket: { remoteAddress: peer } });
	nameClientAddress(req, {} as never, () => {});
	assert.equal(req.headers[CLIENT_ADDRESS_HEADER], req.ip, "Better Auth gets the address Express resolved");
	return req.ip;
}

const trust = appTrusting([]).get("trust proxy fn") as (address: string, index: number) => boolean;
for (const address of ["127.0.0.1", "10.0.0.4", "172.16.0.4", "192.168.1.4", "169.254.1.4"]) {
	assert.equal(trust(address, 0), true, address);
}
assert.equal(trust("203.0.113.10", 0), false);
assert.equal(trust("104.16.0.9", 0), false, "no public proxy is trusted unless named");

// A client that reaches the API itself cannot choose its address by any header.
for (const app of [appTrusting([]), appTrusting(CLOUDFLARE)]) {
	assert.equal(clientAddress(app, "203.0.113.10", {
		"x-forwarded-for": "198.51.100.66",
		[CLIENT_ADDRESS_HEADER]: "198.51.100.66",
		"cf-connecting-ip": "198.51.100.66",
		"x-real-ip": "198.51.100.66",
	}), "203.0.113.10");
}

// Behind a private gateway alone (the reference Caddy as the edge), as before.
assert.equal(clientAddress(appTrusting([]), "10.0.1.5", { "x-forwarded-for": "198.51.100.7" }), "198.51.100.7");

// Behind Cloudflare, Traefik and the gateway, each appending its peer: a
// forged first entry, the client, the Cloudflare edge, Traefik. The socket peer
// is the gateway.
const throughCloudflare = { "x-forwarded-for": "198.51.100.66, 198.51.100.7, 104.16.0.9, 10.0.1.2" };
assert.equal(clientAddress(appTrusting(CLOUDFLARE), "10.0.1.5", throughCloudflare), "198.51.100.7");
// Without the edge named, every person behind one edge shares its address.
assert.equal(clientAddress(appTrusting([]), "10.0.1.5", throughCloudflare), "104.16.0.9");
// IPv6 edges and clients resolve the same way.
assert.equal(clientAddress(appTrusting(CLOUDFLARE), "10.0.1.5", {
	"x-forwarded-for": "2001:db8::7, 2400:cb00:2049::1, 10.0.1.2",
}), "2001:db8::7");

console.log("client address self-check: OK");
