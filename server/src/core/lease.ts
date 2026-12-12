import { Db } from 'mongodb';
import { ClaimedJob } from '../types';

/**
 * Fenced lease renewal (spec 6.2, R6, R7).
 *
 * A running attempt keeps its job by pushing `lease_expires_at` forward with
 * ONE pipeline update filtered on { id, fence, status: 'running' }. Invariants:
 *
 *   - The new expiry is $$NOW + timeout_ms + 30 s grace, computed on the
 *     database clock; the worker's clock is never compared (R7).
 *   - If the filter matches nothing (reaper reclaimed the job, it was
 *     cancelled, or another worker claimed it with a higher fence) the result
 *     is 'fenced_out' and the caller must stop work and write nothing.
 *   - Driver errors are NOT swallowed. They are re-thrown so the caller can
 *     treat them as transient and retry on the next tick; only the lease
 *     expiring (or a fenced_out answer) ends the attempt.
 */

const LEASE_GRACE_MS = 30_000;
const DEFAULT_TIMEOUT_MS = 300_000;
const MAX_RENEW_INTERVAL_MS = 5_000;

export async function renewLease(db: Db, job: ClaimedJob): Promise<'renewed' | 'fenced_out'> {
  const res = await db.collection('jobs').updateOne({ id: job.id, fence: job.fence, status: 'running' }, [
    {
      $set: {
        lease_expires_at: {
          $add: ['$$NOW', { $ifNull: ['$timeout_ms', DEFAULT_TIMEOUT_MS] }, LEASE_GRACE_MS],
        },
        updated_at: '$$NOW',
      },
    },
  ]);
  return res.matchedCount === 0 ? 'fenced_out' : 'renewed';
}

/** How often to renew: a third of the lease, capped at 5 s. */
export function renewIntervalMs(job: Pick<ClaimedJob, 'timeout_ms'>): number {
  const timeout = job.timeout_ms ?? DEFAULT_TIMEOUT_MS;
  return Math.min((timeout + LEASE_GRACE_MS) / 3, MAX_RENEW_INTERVAL_MS);
}
