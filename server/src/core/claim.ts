import { Db } from 'mongodb';
import { v4 as uuidv4 } from 'uuid';
import { ClaimedJob } from '../types';
import { attachReservation, returnSlot } from './slots';
import { LEASE_GRACE_MS, DEFAULT_TIMEOUT_MS } from './constants';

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
 *
 * After the execution row is inserted the claim re-checks { id, fence,
 * status: 'running' }. A cancel (or reaper) that landed between our running
 * write and the reservation attach / execution insert found nothing to clean
 * up, so we close our own execution row as failed 'cancelled', return the slot
 * and return null instead of handing a dead job to a worker.
 *
 * A paused queue is never claimed from. reserveSlot already filters on the live
 * is_paused, but a pause can land between reserve and claim (and a worker's queue
 * list may be stale), so claimJob re-reads the queue and returns null if it is
 * paused now. A pause that lands after this check still lets that one claim through:
 * it is an ordinary running job and finishes normally.
 *
 * Reservation contract: whenever claimJob returns null OR throws, the caller
 * still owns the reservation and must call returnSlot(reservationId). That is
 * safe even if the reservation is already gone, because returnSlot only
 * decrements when it actually deletes a document.
 */

export async function claimJob(
  db: Db,
  queueId: string,
  workerId: string,
  reservationId: string,
  deps: ClaimDeps = {}
): Promise<ClaimedJob | null> {
  const jobs = db.collection('jobs');
  if (await db.collection('queues').findOne({ id: queueId, is_paused: true }, { projection: { _id: 1 } })) {
    return null;
  }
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
          lease_owner: { $literal: workerId },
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

  await deps.beforeAttach?.();
  const attached = await attachReservation(db, reservationId, job.id);
  if (!attached) {
    await putBack(db, job.id, job.fence);
    return null;
  }

  const executionId = uuidv4();
  try {
    await (deps.insertExecution ?? insertExecution)(db, {
      executionId,
      jobId: job.id,
      workerId,
      attemptNumber: (job.attempt_count ?? 0) + 1,
      fence: job.fence,
    });
  } catch (err) {
    await putBack(db, job.id, job.fence).catch(() => undefined);
    throw err;
  }

  await deps.beforeRecheck?.();
  const still = await jobs.findOne(
    { id: job.id, fence: job.fence, status: 'running' },
    { projection: { _id: 1 } }
  );
  if (!still) {
    await db.collection('job_executions').updateOne({ id: executionId, status: 'running' }, [
      {
        $set: {
          status: 'failed',
          finished_at: '$$NOW',
          duration_ms: { $dateDiff: { startDate: '$started_at', endDate: '$$NOW', unit: 'millisecond' } },
          error: { $literal: 'cancelled' },
        },
      },
    ]);
    await returnSlot(db, queueId, reservationId);
    return null;
  }

  const { _id, ...rest } = job as Record<string, any>;
  return { ...rest, reservation_id: reservationId, execution_id: executionId } as ClaimedJob;
}

export interface ExecutionInsert {
  executionId: string;
  jobId: string;
  workerId: string;
  attemptNumber: number;
  fence: number;
}

/** Test seam: lets tests make the execution-row insert fail. */
export interface ClaimDeps {
  insertExecution?: (db: Db, row: ExecutionInsert) => Promise<void>;
  /** Runs after the running write, before the reservation attach. */
  beforeAttach?: () => Promise<void>;
  /** Runs after the execution insert, before the still-running re-check. */
  beforeRecheck?: () => Promise<void>;
}

export async function insertExecution(db: Db, r: ExecutionInsert): Promise<void> {
  await db.collection('job_executions').updateOne(
    { id: r.executionId },
    [
      {
        $set: {
          id: { $literal: r.executionId },
          job_id: { $literal: r.jobId },
          worker_id: { $literal: r.workerId },
          attempt_number: { $literal: r.attemptNumber },
          fence: { $literal: r.fence },
          status: 'running',
          started_at: '$$NOW',
        },
      },
    ],
    { upsert: true }
  );
}

/**
 * Undoes our own claim. Fenced so only the claimer's update matches; the fence
 * stays incremented and attempt_count is untouched. Status goes to `queued`
 * even if the job was scheduled/retrying: run_at is unchanged, so it is still
 * claimable immediately.
 */
async function putBack(db: Db, jobId: string, fence: number): Promise<void> {
  await db.collection('jobs').updateOne({ id: jobId, fence, status: 'running' }, [
    {
      $set: {
        status: 'queued',
        lease_owner: null,
        lease_expires_at: null,
        started_at: null,
        updated_at: '$$NOW',
      },
    },
  ]);
}
