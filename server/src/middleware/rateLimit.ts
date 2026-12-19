import { Request, Response, NextFunction } from 'express';
import { Db } from 'mongodb';
import { getDb } from '../db/client';
import { asyncHandler } from './errors';

/**
 * Per-API-key fixed-window rate limit for /v1, shared by every API instance through Mongo.
 *
 * Each request does one upsert-and-increment on `rate_windows` keyed by { key_hash, window } where
 * window = floor(seconds). The unique index on that pair (db/indexes.ts) makes concurrent first
 * requests of a window converge on one document, and a lost race (11000) is retried once. The
 * request that brings the count above the limit gets 429 with `Retry-After: 1`. Documents carry
 * `expires_at = window + 2 s`, which the TTL index removes. The window number comes from the
 * database clock, via an offset measured against `hello.localTime` and refreshed every 30 s, so
 * API instances with skewed clocks still share windows. If the clock query fails the local clock
 * is used. Only the key's hash is stored. Counting happens after authentication, so unauthenticated
 * requests never create rate-limit documents.
 */

const COLLECTION = 'rate_windows';
const DUPLICATE_KEY = 11000;
const OFFSET_REFRESH_MS = 30_000;

export interface DbClock {
  /** Current time in ms on the database's clock (local clock plus the measured offset). */
  nowMs(db: Db): Promise<number>;
}

/**
 * Measures database time minus local time around a `hello` round trip and reuses it for
 * OFFSET_REFRESH_MS. `localNow` is injectable so the logic is testable without a server.
 */
export function createDbClock(localNow: () => number = Date.now): DbClock {
  let offset = { ms: 0, measuredAt: -Infinity };
  return {
    async nowMs(db) {
      const local = localNow();
      if (local - offset.measuredAt >= OFFSET_REFRESH_MS) {
        try {
          const hello = await db.command({ hello: 1 });
          const after = localNow();
          // The server stamped localTime somewhere inside the round trip: assume its middle.
          offset = { ms: (hello.localTime as Date).getTime() - (local + after) / 2, measuredAt: after };
        } catch {
          // Keep the old offset and try again in 5 s.
          offset = { ms: offset.ms, measuredAt: local - OFFSET_REFRESH_MS + 5_000 };
        }
      }
      return localNow() + offset.ms;
    },
  };
}

async function countRequest(db: Db, keyHash: string, window: number): Promise<number> {
  const update = () =>
    db.collection(COLLECTION).findOneAndUpdate(
      { key_hash: keyHash, window },
      { $inc: { count: 1 }, $setOnInsert: { expires_at: new Date((window + 2) * 1000) } },
      { upsert: true, returnDocument: 'after', projection: { count: 1 } }
    );
  const countOf = async () => (await update())?.count as number;
  try {
    return await countOf();
  } catch (err) {
    if ((err as { code?: number }).code !== DUPLICATE_KEY) throw err;
    return countOf();
  }
}

export interface RateLimitOptions {
  /** Fixes "now" in ms (tests). Without it the window comes from the database clock. */
  now?: () => number;
}

/** Express middleware: at most `limitPerSec` requests per second per API key (requireApiKey must run first). */
export function rateLimitPerKey(limitPerSec: number, opts: RateLimitOptions = {}) {
  const clock = createDbClock();
  return asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
    const db = getDb();
    const window = Math.floor((opts.now ? opts.now() : await clock.nowMs(db)) / 1000);
    const count = await countRequest(db, req.apiKeyHash as string, window);
    if (count > limitPerSec) {
      res.setHeader('Retry-After', '1');
      res.status(429).json({ error: 'Rate limit exceeded' });
      return;
    }
    next();
  });
}
