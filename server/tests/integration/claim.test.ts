import { Db } from 'mongodb';
import { startTestDb, resetDb, stopTestDb } from '../helpers/db';
import { makeOrgProjectQueue, makeJob } from '../helpers/factories';
import { reserveSlot, returnSlot } from '../../src/core/slots';
import { claimJob, insertExecution } from '../../src/core/claim';
import { cancelJob } from '../../src/core/cancel';

describe('claimJob', () => {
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

  const past = (ms = 1000) => new Date(Date.now() - ms);

  async function claim(queueId: string, workerId = 'w1') {
    const reservation = await reserveSlot(db, queueId, workerId);
    if (!reservation) return null;
    return claimJob(db, queueId, workerId, reservation);
  }

  async function newQueue(overrides: Record<string, unknown> = {}) {
    const { queue } = await makeOrgProjectQueue(db, { queue: { running_count: 0, concurrency_limit: 5, ...overrides } });
    return queue;
  }

  it('claims a scheduled job once run_at has passed (B1)', async () => {
    const queue = await newQueue();
    const job = await makeJob(db, queue.id, { status: 'scheduled', run_at: past() });
    const claimed = await claim(queue.id);
    expect(claimed?.id).toBe(job.id);
    expect(claimed?.status).toBe('running');
    expect(claimed?.lease_owner).toBe('w1');
    expect(claimed?.reservation_id).toEqual(expect.any(String));
    const exec = await db.collection('job_executions').findOne({ id: claimed?.execution_id });
    expect(exec).toMatchObject({
      job_id: job.id,
      worker_id: 'w1',
      attempt_number: 1,
      fence: 1,
      status: 'running',
    });
    const reservation = await db
      .collection('queue_slot_reservations')
      .findOne({ id: claimed?.reservation_id });
    expect(reservation?.job_id).toBe(job.id);
  });

  it('a queue paused after the slot was reserved yields null and claims nothing (Review Focus 5)', async () => {
    const queue = await newQueue();
    const job = await makeJob(db, queue.id, { status: 'queued', run_at: past() });
    // The poll read the queue as unpaused and reserved a slot...
    const reservation = (await reserveSlot(db, queue.id, 'w1'))!;
    expect(reservation).toEqual(expect.any(String));
    // ...then the queue is paused before the claim.
    await db.collection('queues').updateOne({ id: queue.id }, { $set: { is_paused: true } });

    expect(await claimJob(db, queue.id, 'w1', reservation)).toBeNull();
    expect(await db.collection('jobs').findOne({ id: job.id })).toMatchObject({ status: 'queued', fence: 0, attempt_count: 0 });
    expect(await db.collection('job_executions').countDocuments()).toBe(0);
    // claimJob leaves the slot to the caller, so the count is unchanged until returnSlot...
    expect((await db.collection('queues').findOne({ id: queue.id }))!.running_count).toBe(1);
    // ...and returning it, as the runner does, brings it back to 0.
    await returnSlot(db, queue.id, reservation);
    expect((await db.collection('queues').findOne({ id: queue.id }))!.running_count).toBe(0);

    // Resuming makes the job claimable again.
    await db.collection('queues').updateOne({ id: queue.id }, { $set: { is_paused: false } });
    expect((await claim(queue.id))?.id).toBe(job.id);
  });

  it('does not claim a scheduled job whose run_at is in the future', async () => {
    const queue = await newQueue();
    await makeJob(db, queue.id, { status: 'scheduled', run_at: new Date(Date.now() + 3_600_000) });
    const res = await claimJob(db, queue.id, 'w1', 'no-such-reservation');
    expect(res).toBeNull();
  });

  it('increments fence on each claim and numbers attempts', async () => {
    const queue = await newQueue();
    const job = await makeJob(db, queue.id, { run_at: past() });
    const first = await claim(queue.id);
    expect(first?.fence).toBe(1);

    await db
      .collection('jobs')
      .updateOne({ id: job.id }, { $set: { status: 'queued', attempt_count: 1 } });
    const second = await claim(queue.id);
    expect(second?.fence).toBe(2);
    const exec = await db.collection('job_executions').findOne({ id: second?.execution_id });
    expect(exec?.attempt_number).toBe(2);
    expect(exec?.fence).toBe(2);
  });

  it('sets lease_expires_at to roughly now + timeout_ms + 30000', async () => {
    const queue = await newQueue();
    await makeJob(db, queue.id, { run_at: past(), timeout_ms: 60_000 });
    const before = Date.now();
    const claimed = await claim(queue.id);
    const after = Date.now();
    const lease = (claimed!.lease_expires_at as Date).getTime();
    expect(lease).toBeGreaterThanOrEqual(before + 90_000 - 2000);
    expect(lease).toBeLessThanOrEqual(after + 90_000 + 2000);
  });

  it('20 concurrent claimers on 5 jobs claim each job exactly once', async () => {
    const queue = await newQueue({ concurrency_limit: 50 });
    for (let i = 0; i < 5; i++) await makeJob(db, queue.id, { run_at: past() });
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) => claim(queue.id, `worker-${i}`))
    );
    const ids = results.filter((r) => r !== null).map((r) => r!.id);
    const claimed = results.filter((r) => r !== null);
    expect(ids).toHaveLength(5);
    expect(new Set(ids).size).toBe(5);
    expect(claimed.every((c) => c!.fence === 1)).toBe(true);
    expect(new Set(claimed.map((c) => c!.execution_id)).size).toBe(5);
    expect(await db.collection('job_executions').countDocuments()).toBe(5);
    expect(
      await db.collection('queue_slot_reservations').countDocuments({ job_id: { $ne: null } })
    ).toBe(5);
    const stillRunning = await db.collection('jobs').countDocuments({ status: 'running' });
    expect(stillRunning).toBe(5);
  });

  it('orders by priority, then run_at', async () => {
    const queue = await newQueue({ concurrency_limit: 10 });
    const lowOld = await makeJob(db, queue.id, { priority: 0, run_at: past(5000) });
    const highNew = await makeJob(db, queue.id, { priority: 5, run_at: past(1000) });
    const highOld = await makeJob(db, queue.id, { priority: 5, run_at: past(3000) });
    const order = [];
    for (let i = 0; i < 3; i++) order.push((await claim(queue.id))?.id);
    expect(order).toEqual([highOld.id, highNew.id, lowOld.id]);
  });

  it('puts the job back without consuming an attempt when the reservation is gone', async () => {
    const queue = await newQueue();
    const job = await makeJob(db, queue.id, { run_at: past() });
    const res = await claimJob(db, queue.id, 'w1', 'vanished-reservation');
    expect(res).toBeNull();
    const after = await db.collection('jobs').findOne({ id: job.id });
    expect(after).toMatchObject({
      status: 'queued',
      lease_owner: null,
      lease_expires_at: null,
      attempt_count: 0,
      fence: 1,
    });
    expect(await db.collection('job_executions').countDocuments({ job_id: job.id })).toBe(0);
  });

  it('puts the job back and rethrows when the execution insert fails', async () => {
    const queue = await newQueue({ concurrency_limit: 5 });
    const job = await makeJob(db, queue.id, { run_at: past() });
    const reservation = await reserveSlot(db, queue.id, 'w1');
    await expect(
      claimJob(db, queue.id, 'w1', reservation!, {
        insertExecution: async () => {
          throw new Error('boom');
        },
      })
    ).rejects.toThrow('boom');
    const after = await db.collection('jobs').findOne({ id: job.id });
    expect(after).toMatchObject({
      status: 'queued',
      lease_owner: null,
      lease_expires_at: null,
      started_at: null,
      attempt_count: 0,
      fence: 1,
    });
    // Caller still owns the reservation and returns it.
    await returnSlot(db, queue.id, reservation!);
    expect((await db.collection('queues').findOne({ id: queue.id }))?.running_count).toBe(0);
    expect(await db.collection('queue_slot_reservations').countDocuments()).toBe(0);
  });

  describe('cancel racing a claim', () => {
    async function assertClean(queueId: string, jobId: string) {
      expect((await db.collection('queues').findOne({ id: queueId }))!.running_count).toBe(0);
      expect(await db.collection('job_executions').countDocuments({ job_id: jobId, status: 'running' })).toBe(0);
      expect(await db.collection('queue_slot_reservations').countDocuments({ queue_id: queueId })).toBe(0);
      expect((await db.collection('jobs').findOne({ id: jobId }))!.status).toBe('cancelled');
    }

    it('cancel before the execution insert: claim returns null and cleans up', async () => {
      const queue = await newQueue();
      const job = await makeJob(db, queue.id, { run_at: past() });
      const reservation = (await reserveSlot(db, queue.id, 'w1'))!;
      const res = await claimJob(db, queue.id, 'w1', reservation, {
        insertExecution: async (d, row) => {
          expect(await cancelJob(d, job.id)).toBe('cancelled');
          await insertExecution(d, row);
        },
      });
      expect(res).toBeNull();
      await returnSlot(db, queue.id, reservation); // caller contract, harmless
      await assertClean(queue.id, job.id);
      const exec = await db.collection('job_executions').findOne({ job_id: job.id });
      expect(exec).toMatchObject({ status: 'failed', error: 'cancelled' });
    });

    it('cancel between the running write and the reservation attach', async () => {
      const queue = await newQueue();
      const job = await makeJob(db, queue.id, { run_at: past() });
      const reservation = (await reserveSlot(db, queue.id, 'w1'))!;
      const res = await claimJob(db, queue.id, 'w1', reservation, {
        beforeAttach: async () => {
          expect(await cancelJob(db, job.id)).toBe('cancelled');
        },
      });
      expect(res).toBeNull();
      await assertClean(queue.id, job.id);
    });

    it('cancel between the execution insert and the re-check', async () => {
      const queue = await newQueue();
      const job = await makeJob(db, queue.id, { run_at: past() });
      const reservation = (await reserveSlot(db, queue.id, 'w1'))!;
      const res = await claimJob(db, queue.id, 'w1', reservation, {
        beforeRecheck: async () => {
          await cancelJob(db, job.id);
        },
      });
      expect(res).toBeNull();
      await assertClean(queue.id, job.id);
    });
  });
});
