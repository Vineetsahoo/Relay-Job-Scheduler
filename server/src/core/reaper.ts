import { Db } from 'mongodb';
import { ClaimedJob } from '../types';
import { finishAttempt } from './attempt';
import { metrics } from './metrics';

/**
 * Lease reaper and slot repair (spec 6.2, 6.3, B4, B11, R1, R7).
 *
 * reapExpiredLeases finds running jobs whose lease_expires_at is before the
 * DATABASE clock ($expr with $$NOW) and ends each attempt through
 * finishAttempt({kind:'lost'}) with the job's own fence. That update is
 * fenced, so two reapers (or a reaper and a late worker) cannot both apply:
 * the loser gets 'fenced_out' and is not counted. A zombie worker that
 * finishes later holds a stale fence and is rejected the same way.
 *
 * repairSlots fixes counter leaks that the fenced paths cannot see: (1)
 * reservations pointing at a job that is no longer running, (2) provisional
 * reservations (job_id null, older than 60 s) of workers whose heartbeat is
 * older than 30 s or whose worker doc is gone. Every release is
 * delete-then-decrement-only-if-deleted, so repairs are idempotent. Both
 * staleness tests use $$NOW; worker clocks are never compared.
 */

const RESERVATION_STALE_MS = 60_000;
const HEARTBEAT_STALE_MS = 30_000;
const REPAIR_BATCH = 500;

export async function reapExpiredLeases(db: Db, limit = 100): Promise<number> {
  const expired = await db
    .collection('jobs')
    .find({ status: 'running', $expr: { $lt: ['$lease_expires_at', '$$NOW'] } })
    .limit(limit)
    .toArray();
  let applied = 0;
  for (const doc of expired) {
    const { _id, ...rest } = doc as Record<string, any>;
    // Look up the attempt's execution row; the job is reaped even if it is missing.
    const exec = await db
      .collection('job_executions')
      .findOne({ job_id: rest.id, fence: rest.fence, status: 'running' }, { projection: { id: 1 } });
    // reservation_id is absent: finishAttempt releases the slot by job_id.
    const job = { ...rest, execution_id: exec?.id } as ClaimedJob;
    // requireExpiredLease: the read above may be stale; the write re-checks expiry.
    if ((await finishAttempt(db, job, { kind: 'lost' }, { requireExpiredLease: true })) === 'applied') {
      applied++;
      metrics.leasesReaped.inc();
    }
  }
  return applied;
}

export async function repairSlots(db: Db): Promise<{ orphanedReleased: number; deadWorkerReleased: number }> {
  const reservations = db.collection('queue_slot_reservations');
  let orphanedReleased = 0;
  let deadWorkerReleased = 0;

  // 1. Attached reservations whose job is no longer running. The $lookup keeps only
  // orphans, so they are reachable however many healthy reservations exist.
  const orphans = await reservations
    .aggregate([
      { $match: { job_id: { $ne: null } } },
      { $lookup: { from: 'jobs', localField: 'job_id', foreignField: 'id', as: 'job' } },
      { $match: { job: { $not: { $elemMatch: { status: 'running' } } } } },
      { $limit: REPAIR_BATCH },
      { $project: { id: 1, queue_id: 1, job_id: 1 } },
    ])
    .toArray();
  for (const r of orphans) {
    // Residual window: between this re-check and the delete a re-claim could attach
    // a NEW reservation, but we delete by this reservation's id, so only it goes.
    const stillRunning = await db.collection('jobs').findOne({ id: r.job_id, status: 'running' }, { projection: { _id: 1 } });
    if (stillRunning) continue;
    const del = await reservations.deleteOne({ id: r.id, queue_id: r.queue_id });
    if (del.deletedCount === 1) {
      await db.collection('queues').updateOne({ id: r.queue_id }, { $inc: { running_count: -1 } });
      orphanedReleased++;
    }
  }

  // 2. Old unattached reservations of dead workers.
  const stale = await reservations
    .find({
      job_id: null,
      $expr: { $lt: ['$reserved_at', { $subtract: ['$$NOW', RESERVATION_STALE_MS] }] },
    })
    .sort({ reserved_at: 1 })
    .limit(REPAIR_BATCH)
    .toArray();
  if (stale.length) {
    const workerIds = [...new Set(stale.map((r) => r.worker_id))];
    const alive = new Set(
      (
        await db
          .collection('workers')
          .find(
            {
              id: { $in: workerIds },
              $expr: { $gte: ['$last_heartbeat_at', { $subtract: ['$$NOW', HEARTBEAT_STALE_MS] }] },
            },
            { projection: { id: 1 } }
          )
          .toArray()
      ).map((w) => w.id)
    );
    for (const r of stale) {
      if (alive.has(r.worker_id)) continue;
      // job_id: null in the filter so a racing attach wins; decrement only if we deleted.
      const del = await reservations.deleteOne({ id: r.id, job_id: null });
      if (del.deletedCount === 1) {
        await db.collection('queues').updateOne({ id: r.queue_id }, { $inc: { running_count: -1 } });
        deadWorkerReleased++;
      }
    }
  }
  return { orphanedReleased, deadWorkerReleased };
}
