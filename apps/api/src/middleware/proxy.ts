import type { Application, NextFunction, Request, Response } from "express";
import { CLIENT_ADDRESS_HEADER } from "@musubi/auth/client-address";

/**
 * Trust forwarding headers only from infrastructure: private and loopback
 * peers, and the public proxies the operator named (TRUSTED_PROXIES, e.g. a
 * CDN). Express walks X-Forwarded-For from the right past trusted hops, so an
 * address a client wrote into the header itself is never taken.
 */
export function trustProxies(app: Application, publicProxies: readonly string[]) {
	app.set("trust proxy", ["loopback", "linklocal", "uniquelocal", ...publicProxies]);
}

/** Hands the resolved client address to Better Auth (see CLIENT_ADDRESS_HEADER). */
export function nameClientAddress(req: Request, _res: Response, next: NextFunction) {
	delete req.headers[CLIENT_ADDRESS_HEADER];
	if (req.ip) req.headers[CLIENT_ADDRESS_HEADER] = req.ip;
	next();
}
