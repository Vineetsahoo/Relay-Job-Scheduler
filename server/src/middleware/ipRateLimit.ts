import { Request, Response, NextFunction, RequestHandler } from 'express';
import ipaddr from 'ipaddr.js';

/**
 * Fixed-window limiters for the unauthenticated auth routes (spec S10).
 *
 * A limiter counts requests per key inside a window; request number max+1 and later get
 * 429 with Retry-After until the window ends. Keys: clientKey() for the per-IP limiter and
 * the lowercase email for the per-account login limiter. clientKey collapses an address to
 * what one client controls: IPv4 as is, an IPv4-mapped IPv6 address (::ffff:a.b.c.d) to its
 * IPv4, and any other IPv6 address to its /64 prefix, so a client holding a /64 cannot
 * spread across 2^64 buckets. `req.ip` honours X-Forwarded-For only when `trust proxy` is
 * set (TRUST_PROXY). State is process memory (per replica). The map is bounded and ordered
 * by reset time (a window is re-inserted when it restarts), so eviction and the unref'd
 * sweep timer only ever look at the front: O(1) per request, never a full scan.
 */

const MAX_KEYS = 10_000;

/** The bucket for a client address: IPv4, or the /64 of an IPv6 address. Unparseable input is used verbatim. */
export function clientKey(ip: string | undefined): string {
  if (!ip) return 'unknown';
  try {
    const addr = ipaddr.process(ip.split('%')[0]); // process() unwraps IPv4-mapped IPv6 to IPv4
    if (addr.kind() === 'ipv4') return addr.toString();
    const parts = (addr as ipaddr.IPv6).parts.slice(0, 4);
    return `${parts.map((p) => p.toString(16)).join(':')}::/64`;
  } catch {
    return ip;
  }
}

export interface RateLimitOptions {
  max: number;
  windowMs: number;
  /** The bucket key for a request; undefined means "do not limit this request". */
  key: (req: Request) => string | undefined;
  /** Injectable clock for tests. */
  now?: () => number;
}

export type RateLimiter = RequestHandler & { stop(): void };

export function createRateLimiter(opts: RateLimitOptions): RateLimiter {
  const now = opts.now ?? Date.now;
  const windows = new Map<string, { count: number; resetAt: number }>();

  // Insertion order is reset-time order, so expired windows are always a prefix of the map.
  function sweep(t: number): void {
    for (const [k, w] of windows) {
      if (w.resetAt > t) break;
      windows.delete(k);
    }
  }
  const timer = setInterval(() => sweep(now()), Math.max(1000, Math.min(opts.windowMs, 60_000)));
  timer.unref();

  const handler: RequestHandler = (req: Request, res: Response, next: NextFunction) => {
    const key = opts.key(req);
    if (key === undefined) return next();
    const t = now();
    let w = windows.get(key);
    if (!w || w.resetAt <= t) {
      windows.delete(key); // re-insert so the map stays ordered by resetAt
      if (windows.size >= MAX_KEYS) {
        sweep(t);
        // Still full of live windows: drop the one that ends soonest.
        if (windows.size >= MAX_KEYS) windows.delete(windows.keys().next().value as string);
      }
      w = { count: 0, resetAt: t + opts.windowMs };
      windows.set(key, w);
    }
    w.count += 1;
    if (w.count > opts.max) {
      res.setHeader('Retry-After', String(Math.max(1, Math.ceil((w.resetAt - t) / 1000))));
      return res.status(429).json({ error: 'Too many attempts, try again later' });
    }
    next();
  };
  return Object.assign(handler, { stop: () => clearInterval(timer) });
}

/** Per client address (see clientKey). */
export function createIpRateLimiter(opts: Omit<RateLimitOptions, 'key'>): RateLimiter {
  return createRateLimiter({ ...opts, key: (req) => clientKey(req.ip) });
}

/** Per account: the lowercase email in the JSON body, across all IPs. Requests without one are left to validation. */
export function createEmailRateLimiter(opts: Omit<RateLimitOptions, 'key'>): RateLimiter {
  return createRateLimiter({
    ...opts,
    key: (req) => {
      const email = req.body?.email;
      return typeof email === 'string' && email !== '' ? `email:${email.trim().toLowerCase().slice(0, 254)}` : undefined;
    },
  });
}
