import type { NextFunction, Request, Response } from "express";

/**
 * Headers every API response carries.
 *
 * Browser hardening belongs at the HTTP boundary; CSP is limited to framing so
 * the inline boot scripts of the hand-off pages keep working.
 *
 * Nothing this API serves belongs in a search index: the REST surface, Better
 * Auth callbacks, and the hand-off pages whose address is itself the credential
 * (`/invite/<token>`, `/reset-password?token=`, `/delete-account?token=`).
 * `X-Robots-Tag` says so on the response, which is the only signal that still
 * works when such an address is linked from somewhere public: a robots.txt
 * `Disallow` stops the fetch but not the listing of the bare address.
 * `Referrer-Policy` keeps those addresses out of the `Referer` of any request
 * the page makes.
 */
export const BASELINE_RESPONSE_HEADERS = {
  "Content-Security-Policy": "frame-ancestors 'none'",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "X-Robots-Tag": "noindex, nofollow",
} as const;

export function middlewareResponseHeaders(_req: Request, res: Response, next: NextFunction) {
  res.set(BASELINE_RESPONSE_HEADERS);
  next();
}
