import { Request, Response, NextFunction, RequestHandler } from 'express';

/**
 * Per-IP fixed-window limiter for the unauthenticated auth routes (spec S10).
 *
 * Counts requests per `req.ip` inside a window; request number max+1 and later get
 * 429 with Retry-After until the window ends. `req.ip` honours X-Forwarded-For only
 * when Express `trust proxy` is configured (TRUST_PROXY), so by default a client
 * cannot choose its own bucket by sending that header. State is in process memory:
 * with several API replicas the effective limit is max per replica, which is the
 * accepted trade-off for a brute-force brake (the Mongo-backed limiter is for /v1).
 * The map is bounded: expired windows are swept lazily, and past MAX_KEYS the oldest
 * entry is evicted, so an attacker rotating addresses cannot grow memory without limit.
 */

const MAX_KEYS = 10_000;

export interface IpRateLimitOptions {
  max: number;
  windowMs: number;
  /** Injectable clock for tests. */
  now?: () => number;
}

export function createIpRateLimiter(opts: IpRateLimitOptions): RequestHandler {
  const now = opts.now ?? Date.now;
  const windows = new Map<string, { count: number; resetAt: number }>();

  function sweep(t: number): void {
    for (const [k, w] of windows) if (w.resetAt <= t) windows.delete(k);
  }

  return (req: Request, res: Response, next: NextFunction) => {
    const t = now();
    const key = req.ip ?? 'unknown';
    let w = windows.get(key);
    if (!w || w.resetAt <= t) {
      if (windows.size >= MAX_KEYS) {
        sweep(t);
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
}
