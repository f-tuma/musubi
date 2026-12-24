import { isIPv4, isIPv6 } from "node:net";
import { NextFunction, Request, Response } from "express";

/**
 * What counts as one client: an IPv4 address, or the /64 of an IPv6 address,
 * which one subscriber holds whole. Better Auth counts the same way, so both
 * limits see one client where a person rotates addresses within their /64.
 */
export function clientKey(ip: string): string {
  if (!isIPv6(ip)) return ip;
  const lower = ip.toLowerCase();
  const mapped = lower.startsWith("::ffff:") ? lower.slice(7) : "";
  if (isIPv4(mapped)) return mapped;
  const [head = "", tail] = lower.split("::");
  const left = head ? head.split(":") : [];
  const right = tail === undefined ? [] : tail ? tail.split(":") : [];
  // A dotted IPv4 tail holds two groups.
  const groups = [...left, ...Array(8 - left.length - right.length - (right[right.length - 1]?.includes(".") ? 1 : 0)).fill("0"), ...right];
  return `${groups.slice(0, 4).map((group) => group.padStart(4, "0")).join(":")}::/64`;
}

// Fixed-window in-memory rate limiter for the public endpoints (invite preview,
// federation accept) — they take unauthenticated input, so cap the guessing rate.
// ponytail: per-process memory — resets on restart and is per-instance behind a
// load balancer; move to Redis if Musubi ever runs multi-instance.
export function rateLimit(
  max: number,
  windowMs: number,
  options: {
    /**
     * Count per account rather than per address.
     *
     * For anything that makes the server act on a user's behalf — sending mail
     * to an address they chose — the account is the thing to limit. An IP both
     * over-counts (an office behind one NAT) and under-counts (one account
     * roaming across a phone network).
     */
    byUser?: boolean;
  } = {},
) {
  const hits = new Map<string, { count: number; start: number }>();
  return (req: Request, res: Response, next: NextFunction) => {
    const now = Date.now();
    // bounded memory: drop expired windows once the map gets big
    if (hits.size > 10_000) {
      for (const [k, h] of hits) if (now - h.start > windowMs) hits.delete(k);
    }
    const key = (options.byUser ? req.user?.id : undefined) ?? (req.ip === undefined ? "?" : clientKey(req.ip));
    const h = hits.get(key);
    if (!h || now - h.start > windowMs) {
      hits.set(key, { count: 1, start: now });
      return next();
    }
    if (++h.count > max) {
      res.status(429).json({ error: "Too many requests. Try again later." });
      return;
    }
    next();
  };
}
