import { Db } from 'mongodb';
import { v4 as uuidv4 } from 'uuid';
import { ClaimedJob } from '../types';
import { attachReservation } from './slots';

/**
 * Fenced lease claim (spec 6.1, 6.2, B1, R7).
 *
 * A job becomes `running` through exactly one findOneAndUpdate with a
 * pipeline update, so selecting the job, bumping its fence and taking the
 * lease are a single atomic step. Invariants:
 *
 *   - Every successful claim increments `fence` by one, so a stale worker
 *     holding an older fence can never finish, renew or release the job.
 *   - `scheduled` and `retrying` jobs are claimable once `run_at` has passed.
 *   - Every time value (run_at test, lease_expires_at, started_at) comes from
 *     the database clock ($$NOW); the worker's clock is never compared (R7).
 *
 * The caller must already hold a slot reservation. If that reservation has
 * vanished by the time the job is claimed, the job is put back with a fenced
 * update, without consuming an attempt, and null is returned.
 */

const LEASE_GRACE_MS = 30_000;
const DEFAULT_TIMEOUT_MS = 300_000;

export async function claimJob(
  db: Db,
  queueId: string,
  workerId: string,
  reservationId: string
): Promise<ClaimedJob | null> {
  const jobs = db.collection('jobs');
  const job = await jobs.findOneAndUpdate(
    {
      queue_id: queueId,
      status: { $in: ['queued', 'scheduled', 'retrying'] },
      $expr: { $lte: ['$run_at', '$$NOW'] },
    },
    [
      {
        $set: {
          status: 'running',
          lease_owner: workerId,
          fence: { $add: [{ $ifNull: ['$fence', 0] }, 1] },
          lease_expires_at: {
            $add: ['$$NOW', { $ifNull: ['$timeout_ms', DEFAULT_TIMEOUT_MS] }, LEASE_GRACE_MS],
          },
          started_at: '$$NOW',
          updated_at: '$$NOW',
        },
      },
    ],
    { sort: { priority: -1, run_at: 1 }, returnDocument: 'after' }
  );
  if (!job) return null;

  const attached = await attachReservation(db, reservationId, job.id);
  if (!attached) {
    // Reservation is gone (reaped): hand the job back. Fenced so we only undo
    // our own claim; the fence stays incremented and attempt_count untouched.
    await jobs.updateOne({ id: job.id, fence: job.fence, status: 'running' }, [
      {
        $set: {
          status: 'queued',
          lease_owner: null,
          lease_expires_at: null,
          updated_at: '$$NOW',
        },
      },
    ]);
    return null;
  }

  const executionId = uuidv4();
  await db.collection('job_executions').updateOne({ id: executionId }, [
    {
      $set: {
        id: { $literal: executionId },
        job_id: { $literal: job.id },
        worker_id: { $literal: workerId },
        attempt_number: { $literal: (job.attempt_count ?? 0) + 1 },
        fence: { $literal: job.fence },
        status: 'running',
        started_at: '$$NOW',
      },
    },
  ], { upsert: true });

  const { _id, ...rest } = job as Record<string, any>;
  return { ...rest, reservation_id: reservationId, execution_id: executionId } as ClaimedJob;
}
