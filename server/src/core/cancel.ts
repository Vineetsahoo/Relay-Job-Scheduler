import { Db } from 'mongodb';
import { v4 as uuidv4 } from 'uuid';
import { releaseSlotForJob } from './slots';

/**
 * Cancelling a job (spec 6.1, Cancel bullet; Task 1.7).
 *
 * Allowed from scheduled, queued, retrying (conditional update on that status
 * set) and running (best-effort). A running cancel reads the job's fence, then
 * does the same fenced write that ends any attempt: filter { id, fence,
 * status: 'running' }. Only the writer whose update matched does the
 * follow-ups: close the attempt's execution row as failed with error
 * 'cancelled', release the slot, and log. The worker is not interrupted; its
 * next renewLease or finishAttempt matches nothing and returns 'fenced_out',
 * so a cancelled job is never resurrected by the stale worker.
 *
 * The status can change between our read and our write (claimed, finished,
 * reaped). A missed write re-reads and retries, at most MAX_TRIES times, then
 * re-reads once more: a truly non-cancellable status gives 'not_cancellable',
 * otherwise it throws CancelContentionError (the route answers 409 retry).
 *
 * Limitation (best-effort): if the process dies after the job write but before
 * the follow-ups, the execution row stays 'running' and the slot is left to the
 * reaper's slot repair. The request may also already have been delivered.
 *
 * 'claimed' is a legacy status never written by v2 and is deliberately not
 * cancellable.
 */

/** Thrown when the job kept changing state under us; callers should retry. */
export class CancelContentionError extends Error {
  constructor() {
    super('cancel contention');
    this.name = 'CancelContentionError';
  }
}

const PRE_RUN = ['scheduled', 'queued', 'retrying'];
const MAX_TRIES = 5;

export async function cancelJob(
  db: Db,
  jobId: string,
  hooks: { beforeWrite?: () => Promise<void> } = {}
): Promise<'cancelled' | 'not_cancellable'> {
  const jobs = db.collection('jobs');
  for (let i = 0; i < MAX_TRIES; i++) {
    const job = await jobs.findOne(
      { id: jobId },
      { projection: { status: 1, fence: 1, queue_id: 1 } }
    );
    if (!job) return 'not_cancellable';
    const status = job.status as string;
    await hooks.beforeWrite?.();
    const set = { status: 'cancelled', lease_owner: null, lease_expires_at: null, updated_at: '$$NOW' };

    if (PRE_RUN.includes(status)) {
      const res = await jobs.updateOne({ id: jobId, status: { $in: PRE_RUN } }, [{ $set: set }]);
      if (res.matchedCount === 1) {
        await log(db, jobId, null, 'Job cancelled');
        return 'cancelled';
      }
      continue; // status moved (probably claimed); re-read
    }

    if (status === 'running') {
      const fence = job.fence as number;
      const res = await jobs.updateOne({ id: jobId, fence, status: 'running' }, [{ $set: set }]);
      if (res.matchedCount !== 1) continue; // finished, reaped or re-claimed; re-read
      const exec = await db.collection('job_executions').findOneAndUpdate(
        { job_id: jobId, fence, status: 'running' },
        [
          {
            $set: {
              status: 'failed',
              finished_at: '$$NOW',
              duration_ms: { $dateDiff: { startDate: '$started_at', endDate: '$$NOW', unit: 'millisecond' } },
              error: { $literal: 'cancelled' },
            },
          },
        ],
        { includeResultMetadata: false }
      );
      await releaseSlotForJob(db, job.queue_id as string, jobId);
      await log(db, jobId, (exec?.id as string | undefined) ?? null, 'Job cancelled while running');
      return 'cancelled';
    }

    return 'not_cancellable';
  }
  const last = await jobs.findOne({ id: jobId }, { projection: { status: 1 } });
  if (!last || ![...PRE_RUN, 'running'].includes(last.status as string)) return 'not_cancellable';
  throw new CancelContentionError();
}

async function log(db: Db, jobId: string, executionId: string | null, message: string): Promise<void> {
  await db.collection('job_logs').insertOne({
    id: uuidv4(),
    job_id: jobId,
    execution_id: executionId,
    level: 'warn',
    message,
    created_at: new Date(),
  });
}
