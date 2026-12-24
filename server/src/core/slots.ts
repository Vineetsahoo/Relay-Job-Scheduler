import { Db } from 'mongodb';
import { v4 as uuidv4 } from 'uuid';

/**
 * Atomic per-queue concurrency slots (spec 6.3, R1, R10).
 *
 * `queues.running_count` is a counter; each unit of it is backed by exactly
 * one document in `queue_slot_reservations`. MongoDB has no multi-document
 * transactions here, so every step is a single-document atomic operation and
 * the whole design rests on one invariant:
 *
 *   The counter is decremented exactly once per reservation document deleted,
 *   and only by the caller whose delete actually removed that document.
 *
 * A second release of the same slot deletes nothing and therefore
 * decrements nothing, so double releases are harmless. All time comparisons
 * use the database clock ($$NOW), never the worker clock (R7).
 *
 * The invariant holds per operation, not across a crash: the counter and the
 * document are separate writes, so a worker killed between them leaves the
 * counter one off. core/reaper.ts reconcileSlotCounters repairs that in either
 * direction once the divergence has stood unchanged for its confirmation
 * window, so the "exactly once" above is eventual, not instantaneous.
 */

const RUNNABLE_STATUSES = ['queued', 'scheduled', 'retrying'];

/**
 * Cheap probe (R10), then a conditional increment, then the reservation doc.
 * Returns the reservation id, or null when there is no runnable job, the
 * queue is paused, or it is at its concurrency limit.
 */
export async function reserveSlot(db: Db, queueId: string, workerId: string): Promise<string | null> {
  const runnable = await db.collection('jobs').findOne(
    {
      queue_id: queueId,
      status: { $in: RUNNABLE_STATUSES },
      $expr: { $lte: ['$run_at', '$$NOW'] },
    },
    { projection: { _id: 1 } }
  );
  if (!runnable) return null;

  const bumped = await db.collection('queues').updateOne(
    {
      id: queueId,
      is_paused: false,
      // A missing running_count compares as less-than (migration backfills it).
      $expr: { $lt: ['$running_count', '$concurrency_limit'] },
    },
    { $inc: { running_count: 1 } }
  );
  if (bumped.modifiedCount !== 1) return null;

  const reservationId = uuidv4();
  try {
    // Pipeline-style upsert so reserved_at can use the database clock.
    await db.collection('queue_slot_reservations').updateOne(
      { id: reservationId },
      [
        {
          $set: {
            id: { $literal: reservationId },
            queue_id: { $literal: queueId },
            worker_id: { $literal: workerId },
            job_id: null,
            reserved_at: '$$NOW',
          },
        },
      ],
      { upsert: true }
    );
  } catch (err) {
    // The upsert may or may not have applied (ambiguous error). Delete the doc
    // first, ignoring the result: afterwards no reservation exists, so nobody
    // else can decrement for it. The counter was incremented exactly once
    // above, so exactly one decrement here is correct whether or not the doc
    // existed.
    await db
      .collection('queue_slot_reservations')
      .deleteOne({ id: reservationId })
      .catch(() => undefined);
    await db
      .collection('queues')
      .updateOne({ id: queueId }, { $inc: { running_count: -1 } })
      .catch(() => undefined);
    throw err;
  }
  return reservationId;
}

/**
 * Ties a provisional reservation to the job that was claimed with it.
 * Returns false when the reservation no longer exists (e.g. reaped); callers
 * must then abort the claim.
 */
export async function attachReservation(db: Db, reservationId: string, jobId: string): Promise<boolean> {
  const res = await db
    .collection('queue_slot_reservations')
    .updateOne({ id: reservationId }, { $set: { job_id: jobId } });
  return res.matchedCount === 1;
}

/** Gives the slot back when no job was claimed. Safe to call more than once. */
export async function returnSlot(db: Db, queueId: string, reservationId: string): Promise<void> {
  const res = await db
    .collection('queue_slot_reservations')
    .deleteOne({ id: reservationId, queue_id: queueId });
  if (res.deletedCount === 1) await decrement(db, queueId);
}

/**
 * Releases the slot held by a job. Call only after a fenced transition out of
 * `running` has matched. Safe to call more than once.
 */
export async function releaseSlotForJob(db: Db, queueId: string, jobId: string): Promise<boolean> {
  const deleted = await db
    .collection('queue_slot_reservations')
    .findOneAndDelete({ job_id: jobId, queue_id: queueId }, { includeResultMetadata: false });
  if (deleted) await decrement(db, queueId);
  return !!deleted;
}

async function decrement(db: Db, queueId: string): Promise<void> {
  await db.collection('queues').updateOne({ id: queueId }, { $inc: { running_count: -1 } });
}
