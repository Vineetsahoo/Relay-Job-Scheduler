import { Db } from 'mongodb';
import { startTestDb, resetDb, stopTestDb } from '../helpers/db';
import { makeOrgProjectQueue, makeJob } from '../helpers/factories';
import { reserveSlot, releaseSlotForJob } from '../../src/core/slots';
import { claimJob } from '../../src/core/claim';
import { renewLease } from '../../src/core/lease';
import { finishAttempt } from '../../src/core/attempt';
import { cancelJob, CancelContentionError } from '../../src/core/cancel';

describe('cancelJob', () => {
  let db: Db;
  beforeAll(async () => {
    db = await startTestDb();
  }, 120000);
  afterAll(async () => {
    await stopTestDb();
  });
  beforeEach(async () => {
    await resetDb(db);
  });

  const getJob = (id: string) => db.collection('jobs').findOne({ id });
  const runningCount = async (qid: string) => (await db.collection('queues').findOne({ id: qid }))!.running_count;

  it.each(['scheduled', 'queued', 'retrying'])('cancels a %s job', async (status) => {
    const { queue } = await makeOrgProjectQueue(db, { queue: { running_count: 0 } });
    const job = await makeJob(db, queue.id, { status, run_at: new Date(Date.now() + 60_000) });
    expect(await cancelJob(db, job.id)).toBe('cancelled');
    expect((await getJob(job.id))!.status).toBe('cancelled');
    expect(await runningCount(queue.id)).toBe(0);
  });

  it.each(['completed', 'failed', 'dead_letter', 'cancelled', 'claimed'])(
    '%s is not cancellable and is left untouched',
    async (status) => {
      const { queue } = await makeOrgProjectQueue(db);
      const job = await makeJob(db, queue.id, { status });
      expect(await cancelJob(db, job.id)).toBe('not_cancellable');
      expect((await getJob(job.id))!.status).toBe(status);
    }
  );

  it('unknown job is not_cancellable', async () => {
    expect(await cancelJob(db, 'nope')).toBe('not_cancellable');
  });

  async function runningSetup() {
    const { queue } = await makeOrgProjectQueue(db, { queue: { running_count: 0, concurrency_limit: 5 } });
    const job = await makeJob(db, queue.id, { run_at: new Date(Date.now() - 1000) });
    const reservation = (await reserveSlot(db, queue.id, 'w1'))!;
    const claimed = (await claimJob(db, queue.id, 'w1', reservation))!;
    expect(claimed).not.toBeNull();
    return { queue, job, claimed };
  }

  it('cancels a running job: closes execution, frees slot', async () => {
    const { queue, job, claimed } = await runningSetup();
    expect(await runningCount(queue.id)).toBe(1);
    expect(await cancelJob(db, job.id)).toBe('cancelled');
    expect(await getJob(job.id)).toMatchObject({ status: 'cancelled', lease_owner: null, lease_expires_at: null });
    const exec = await db.collection('job_executions').findOne({ id: claimed.execution_id });
    expect(exec).toMatchObject({ status: 'failed', error: 'cancelled' });
    expect(exec!.finished_at).toBeInstanceOf(Date);
    expect(await db.collection('queue_slot_reservations').countDocuments({ job_id: job.id })).toBe(0);
    expect(await runningCount(queue.id)).toBe(0);
  });

  it('running cancel then worker finishAttempt -> fenced_out and running_count === 0', async () => {
    const { queue, job, claimed } = await runningSetup();
    expect(await cancelJob(db, job.id)).toBe('cancelled');
    expect(await finishAttempt(db, claimed, { kind: 'completed', result: { ok: 1 } })).toBe('fenced_out');
    const after = await getJob(job.id);
    expect(after!.status).toBe('cancelled');
    expect(after!.result).toBeNull();
    expect(await runningCount(queue.id)).toBe(0);
  });

  it('renewLease after cancel is fenced_out', async () => {
    const { job, claimed } = await runningSetup();
    expect(await cancelJob(db, job.id)).toBe('cancelled');
    expect(await renewLease(db, claimed)).toBe('fenced_out');
    expect((await getJob(job.id))!.status).toBe('cancelled');
  });

  it('writes a job_logs row after a running cancel', async () => {
    const { job, claimed } = await runningSetup();
    await cancelJob(db, job.id);
    const logs = await db.collection('job_logs').find({ job_id: job.id }).toArray();
    expect(logs).toHaveLength(1);
    expect(logs[0].execution_id).toBe(claimed.execution_id);
  });

  it('cancel after reclaim (new fence) cancels the new attempt; stale worker is fenced out', async () => {
    const { queue, job, claimed } = await runningSetup();
    // Requeue as the reaper would: fenced release of the first attempt's slot.
    await db.collection('jobs').updateOne({ id: job.id }, { $set: { status: 'queued', lease_owner: null, run_at: new Date(Date.now() - 1000) } });
    await releaseSlotForJob(db, queue.id, job.id);
    const reservation = (await reserveSlot(db, queue.id, 'w2'))!;
    const second = (await claimJob(db, queue.id, 'w2', reservation))!;
    expect(second.fence).toBe(claimed.fence + 1);
    expect(await runningCount(queue.id)).toBe(1);
    expect(await cancelJob(db, job.id)).toBe('cancelled');
    expect(await finishAttempt(db, claimed, { kind: 'completed', result: 1 })).toBe('fenced_out');
    expect(await finishAttempt(db, second, { kind: 'completed', result: 1 })).toBe('fenced_out');
    expect(await runningCount(queue.id)).toBe(0);
    expect((await getJob(job.id))!.status).toBe('cancelled');
  });

  it('throws CancelContentionError when the fence keeps changing under it', async () => {
    const { job } = await runningSetup();
    await expect(
      cancelJob(db, job.id, {
        beforeWrite: async () => {
          await db.collection('jobs').updateOne({ id: job.id }, { $inc: { fence: 1 } });
        },
      })
    ).rejects.toBeInstanceOf(CancelContentionError);
  });

  it('a second cancel is not_cancellable and does not double-release the slot', async () => {
    const { queue, job } = await runningSetup();
    expect(await cancelJob(db, job.id)).toBe('cancelled');
    expect(await cancelJob(db, job.id)).toBe('not_cancellable');
    expect(await runningCount(queue.id)).toBe(0);
  });

  it('concurrent cancels: exactly one wins, slot released once', async () => {
    const { queue, job } = await runningSetup();
    const results = await Promise.all([cancelJob(db, job.id), cancelJob(db, job.id), cancelJob(db, job.id)]);
    expect(results.filter((r) => r === 'cancelled')).toHaveLength(1);
    expect(await runningCount(queue.id)).toBe(0);
  });
});
